import { useState, useRef } from 'react'

/*
 * Proactive Drug Interaction Screener — single-file, backend-free version.
 *
 * Two modes:
 *   1. Interaction Screener — checks every pair in a medication list against
 *      openFDA (documented interactions), PubMed (literature), and optionally
 *      Claude (novel-signal reasoning over that literature).
 *   2. Reaction Check — "I reacted to Drug X, I'm about to take Drug Y" —
 *      checks drug-class cross-reactivity (e.g. penicillin/cephalosporin) and
 *      whether Drug Y's FDA label lists the same type of reaction. Fully
 *      keyless; no Claude call involved.
 *
 * SECURITY NOTE — read before you demo this anywhere but your own machine:
 * The API key you paste into the box below is held only in this component's
 * React state (never written to localStorage/sessionStorage, never sent
 * anywhere except directly to api.anthropic.com). BUT calling Claude straight
 * from browser JS means the key is visible in plaintext in your browser's
 * Network tab to anyone who has access to that browser tab/machine — screen
 * shares, recorded demos, or a shared/public StackBlitz link would all leak
 * it. This "bring-your-own-key" pattern is fine for a live demo you personally
 * control. It is NOT a secure architecture for anything a stranger can open —
 * for a real deployment, put the Claude call behind a backend so the key
 * never reaches the browser.
 */

const CLAUDE_MODEL = 'claude-sonnet-5'
const OPENFDA_BASE = 'https://api.fda.gov/drug/label.json'
const RXNAV_BASE = 'https://rxnav.nlm.nih.gov/REST'
const EUTILS_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils'

const SYSTEM_PROMPT = `You are a pharmacology research assistant helping a hackathon prototype screen for POTENTIAL, NOT-YET-DOCUMENTED drug-drug interaction signals in the biomedical literature. You are NOT providing clinical advice, and your output will be labeled to the end user as an unverified research signal, not a diagnosis or clinical recommendation.

Given two drug names and a set of PubMed abstracts that mention both drugs (or related mechanisms/pathways), determine whether there is a plausible mechanistic or empirical signal suggesting these two drugs COULD interact, even though no interaction is listed on FDA labeling.

Be conservative: if the abstracts don't genuinely support a signal (e.g. they just co-mention the drugs in an unrelated context, like a drug list in a demographics table), say signal_detected is false. Only cite PMIDs that actually support your reasoning.

Keep "mechanism_hypothesis" to 2-3 sentences and "summary" to 1-2 sentences — be complete but concise, since your entire response must fit and be valid JSON.

Respond with ONLY valid JSON (no markdown fences, no commentary) matching exactly this schema:
{
  "signal_detected": boolean,
  "confidence": "low" | "medium" | "high",
  "mechanism_hypothesis": string,
  "summary": string,
  "supporting_pmids": [string]
}`

/* ---------------- openFDA: documented interactions ---------------- */

async function getLabelInteractions(drugName) {
  const query = `openfda.generic_name:"${drugName}" openfda.brand_name:"${drugName}" openfda.substance_name:"${drugName}"`
  try {
    const res = await fetch(`${OPENFDA_BASE}?search=${encodeURIComponent(query)}&limit=1`)
    if (!res.ok) return []
    const data = await res.json()
    return (data.results && data.results[0] && data.results[0].drug_interactions) || []
  } catch {
    return []
  }
}

function findInteractionSnippet(blocks, otherDrug) {
  const otherLower = otherDrug.toLowerCase()
  for (const block of blocks) {
    const idx = block.toLowerCase().indexOf(otherLower)
    if (idx !== -1) {
      const start = Math.max(0, idx - 200)
      const end = Math.min(block.length, idx + otherDrug.length + 200)
      return block.slice(start, end).trim()
    }
  }
  return null
}

/* ---------------- openFDA: adverse reaction / warning sections ---------------- */
/* Used only by Reaction Check mode, to see if a described reaction is listed
   for the new drug. Pulls the sections most likely to mention side effects. */

async function getReactionSections(drugName) {
  const query = `openfda.generic_name:"${drugName}" openfda.brand_name:"${drugName}" openfda.substance_name:"${drugName}"`
  try {
    const res = await fetch(`${OPENFDA_BASE}?search=${encodeURIComponent(query)}&limit=1`)
    if (!res.ok) return []
    const data = await res.json()
    const r = data.results && data.results[0]
    if (!r) return []
    return [
      ...(r.adverse_reactions || []),
      ...(r.warnings || []),
      ...(r.warnings_and_cautions || []),
      ...(r.boxed_warning || []),
    ]
  } catch {
    return []
  }
}

/* ---------------- RxNorm: autocomplete (best-effort) ---------------- */
/* RxNav's spellingsuggestions.json endpoint is a typo-correction service, not
   prefix autocomplete — it only returns something once you've typed almost an
   entire (mildly misspelled) word, so it stayed empty for partial input like
   "war" or "ibup" and looked broken while typing. Instead, we fetch RxNorm's
   full display-name list once (cached across the session) and do prefix/
   substring filtering client-side on every keystroke, which is instant once
   the list is loaded. */

let displayNamesCache = null
let displayNamesPromise = null

async function getDisplayNames() {
  if (displayNamesCache) return displayNamesCache
  if (!displayNamesPromise) {
    displayNamesPromise = fetch(`${RXNAV_BASE}/displaynames.json`)
      .then((res) => (res.ok ? res.json() : { displayTermsList: { term: [] } }))
      .then((data) => {
        displayNamesCache = (data.displayTermsList && data.displayTermsList.term) || []
        return displayNamesCache
      })
      .catch(() => {
        displayNamesCache = []
        return displayNamesCache
      })
  }
  return displayNamesPromise
}

async function spellingSuggestions(term) {
  const trimmed = term.trim()
  if (trimmed.length < 2) return []
  const names = await getDisplayNames()
  const lower = trimmed.toLowerCase()
  const startsWith = []
  const includes = []
  for (const name of names) {
    // RxNorm's display-name list stores some entries with odd mixed casing
    // (e.g. "metFORMIN") — lowercase everything so suggestions look clean and
    // consistent with the rest of the app.
    const nameLower = name.toLowerCase()
    if (nameLower.startsWith(lower)) startsWith.push(nameLower)
    else if (nameLower.includes(lower)) includes.push(nameLower)
  }
  startsWith.sort((a, b) => a.length - b.length)
  includes.sort((a, b) => a.length - b.length)
  return [...new Set([...startsWith, ...includes])].slice(0, 8)
}

/* ---------------- PubMed: literature co-occurrence ---------------- */

async function searchCooccurrence(drugA, drugB) {
  const term = `("${drugA}"[tiab]) AND ("${drugB}"[tiab])`
  const params = new URLSearchParams({
    db: 'pubmed',
    term,
    retmax: '6',
    sort: 'date',
    retmode: 'json',
    tool: 'drug-interaction-screener',
    email: 'demo@example.com',
  })
  try {
    const res = await fetch(`${EUTILS_BASE}/esearch.fcgi?${params.toString()}`)
    if (!res.ok) return []
    const data = await res.json()
    return (data.esearchresult && data.esearchresult.idlist) || []
  } catch {
    // If NCBI ever blocks a direct browser call (CORS), we degrade gracefully
    // to "no literature found" instead of breaking the whole screen.
    return []
  }
}

async function fetchAbstracts(pmids) {
  if (pmids.length === 0) return []
  const params = new URLSearchParams({
    db: 'pubmed',
    id: pmids.join(','),
    rettype: 'abstract',
    retmode: 'xml',
    tool: 'drug-interaction-screener',
    email: 'demo@example.com',
  })
  try {
    const res = await fetch(`${EUTILS_BASE}/efetch.fcgi?${params.toString()}`)
    if (!res.ok) return []
    const xmlText = await res.text()
    return parsePubmedXml(xmlText)
  } catch {
    return []
  }
}

function parsePubmedXml(xmlText) {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'text/xml')
  const articles = []
  doc.querySelectorAll('PubmedArticle').forEach((art) => {
    const pmid = art.querySelector('PMID')?.textContent || ''
    const title = art.querySelector('ArticleTitle')?.textContent || ''
    const abstractParts = Array.from(art.querySelectorAll('Abstract AbstractText'))
    const abstract = abstractParts.map((p) => p.textContent).join(' ')
    const journal = art.querySelector('Journal Title')?.textContent || ''
    const year = art.querySelector('JournalIssue PubDate Year')?.textContent || ''
    if (pmid) {
      articles.push({
        pmid,
        title,
        abstract,
        journal,
        year,
        url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      })
    }
  })
  return articles
}

/* ---------------- Claude: novel-signal reasoning ---------------- */

async function analyzePair(drugA, drugB, abstracts, apiKey) {
  if (abstracts.length === 0) {
    return {
      signal_detected: false,
      confidence: 'low',
      mechanism_hypothesis: '',
      summary: 'No co-occurring literature found in PubMed for these two drugs.',
      supporting_pmids: [],
    }
  }

  const litBlock = abstracts
    .map((a) => `PMID ${a.pmid} (${a.year}, ${a.journal}): ${a.title}\n${a.abstract.slice(0, 1500)}`)
    .join('\n\n')
  const userMsg = `Drug A: ${drugA}\nDrug B: ${drugB}\n\nRelevant literature:\n${litBlock}`

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      // Required to let Anthropic's API respond to direct browser-origin requests.
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMsg }],
    }),
  })

  if (!res.ok) {
    const errText = await res.text()
    throw new Error(`Claude API error (${res.status}): ${errText.slice(0, 300)}`)
  }

  const data = await res.json()
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')

  try {
    let cleaned = text.trim()
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(json)?/i, '').replace(/```$/, '').trim()
    }
    return JSON.parse(cleaned)
  } catch {
    return {
      signal_detected: false,
      confidence: 'low',
      mechanism_hypothesis: '',
      summary: `Model response could not be parsed as JSON: ${text.slice(0, 300)}`,
      supporting_pmids: [],
    }
  }
}

/* ---------------- Orchestration: Interaction Screener ---------------- */

function combinations(arr) {
  const pairs = []
  for (let i = 0; i < arr.length; i++) {
    for (let j = i + 1; j < arr.length; j++) pairs.push([arr[i], arr[j]])
  }
  return pairs
}

async function screenPair(drugA, drugB, apiKey, cacheRef) {
  const key = [drugA.toLowerCase(), drugB.toLowerCase()].sort().join('|')
  const hasKey = Boolean(apiKey && apiKey.trim())
  // Only cache results that used a live Claude call. Keyless results are cheap
  // (openFDA + PubMed only) and should recompute so they "upgrade" automatically
  // the moment a key is added, instead of replaying a stale keyless result.
  if (hasKey && cacheRef.current[key]) return cacheRef.current[key]

  const [labelA, labelB] = await Promise.all([getLabelInteractions(drugA), getLabelInteractions(drugB)])
  const snippet = findInteractionSnippet(labelA, drugB) || findInteractionSnippet(labelB, drugA)

  let result
  if (snippet) {
    result = {
      drug_a: drugA,
      drug_b: drugB,
      status: 'known_interaction',
      summary: snippet,
      source: 'FDA Drug Label',
      evidence: [],
    }
  } else {
    const pmids = await searchCooccurrence(drugA, drugB)
    const abstracts = await fetchAbstracts(pmids)

    if (!hasKey && abstracts.length === 0) {
      // No key, and no related literature either: this is the only keyless case
      // where a confident "nothing found anywhere" answer is honest to give.
      result = {
        drug_a: drugA,
        drug_b: drugB,
        status: 'no_warning_found',
        summary:
          'These two are not listed as interacting on FDA labeling, and no related literature ' +
          "turned up either. If you notice anything unusual after taking them together, or " +
          'either one is new to you, check with a pharmacist — most answer questions like this ' +
          'for free over the phone.',
        source: 'FDA Drug Label + PubMed',
        evidence: [],
      }
    } else if (!hasKey) {
      // No key, but related literature DOES exist and hasn't been reviewed —
      // do NOT show a reassuring "no warnings" verdict here. We don't yet know
      // whether that literature points to a real signal (it sometimes does),
      // so this stays a distinct, honestly-uncertain state, not a green check.
      result = {
        drug_a: drugA,
        drug_b: drugB,
        status: 'unanalyzed_literature',
        summary:
          `Not listed as interacting on FDA labeling, but ${abstracts.length} related paper${
            abstracts.length === 1 ? '' : 's'
          } exist in PubMed that haven't been reviewed — we can't yet tell you whether these ` +
          'interact. Add an API key (top right) for Claude to analyze them, or check with a ' +
          'pharmacist in the meantime.',
        source: 'PubMed (unanalyzed)',
        evidence: abstracts.slice(0, 3).map((a) => ({
          pmid: a.pmid,
          title: a.title || `PMID ${a.pmid}`,
          journal: a.journal,
          year: a.year,
          snippet: a.abstract.slice(0, 300),
          url: a.url,
        })),
      }
    } else {
      const analysis = await analyzePair(drugA, drugB, abstracts, apiKey)
      const supportingIds = new Set(analysis.supporting_pmids || [])
      const cited = abstracts.filter((a) => supportingIds.has(a.pmid))
      const chosen = cited.length ? cited : abstracts.slice(0, 3)
      const evidence = chosen.map((a) => ({
        pmid: a.pmid,
        title: a.title || `PMID ${a.pmid}`,
        journal: a.journal,
        year: a.year,
        snippet: a.abstract.slice(0, 300),
        url: a.url,
      }))
      result = {
        drug_a: drugA,
        drug_b: drugB,
        status: analysis.signal_detected ? 'potential_novel_signal' : 'no_signal_found',
        summary: analysis.summary || '',
        mechanism_hypothesis: analysis.mechanism_hypothesis || null,
        confidence: analysis.confidence,
        source: abstracts.length ? 'PubMed + Claude Analysis' : 'None',
        evidence,
      }
    }
  }

  if (hasKey) cacheRef.current[key] = result
  return result
}

/* ---------------- Orchestration: Reaction Check ---------------- */
/* Class-based cross-reactivity + FDA-label reaction matching, always keyless.
   Three layers:
     1. Drug-class lookup against a curated list of clinically recognized
        cross-reactivity families (e.g. penicillins, cephalosporins, NSAIDs).
        This is a deliberately small, hand-picked list rather than a live API
        call, because it needs to be reliable for a small set of well-known
        allergy classes rather than exhaustive.
     2. If no class link, check whether the new drug's FDA label (adverse
        reactions / warnings sections) mentions the same kind of reaction the
        user described.
     3. If neither of those find anything AND an API key is present, ask
        Claude to reason more broadly — shared metabolic pathways, structural
        similarity, immune mechanism overlap — instead of stopping at "not
        found." Optional; the tool still gives a full answer without a key. */

const REACTION_SYSTEM_PROMPT = `You are a pharmacology assistant helping a hackathon prototype assess whether a new medication could plausibly cause the same type of reaction a patient had with a different medication in the past. You are NOT providing clinical advice, and your output will be labeled to the end user as an unverified AI-generated hypothesis, not a diagnosis.

The two drugs are NOT in the same or a directly related drug class (already checked separately), and the new drug's FDA label does not explicitly list the described reaction (also already checked). Your job is to reason more broadly: consider shared metabolic pathways (e.g. CYP450 enzymes), structural similarity, immune mechanism overlap, or other pharmacological reasons the reaction could still recur with the new drug.

Be conservative: if there isn't a genuine plausible mechanism, say risk_detected is false. Do not speculate wildly.

Keep "mechanism_hypothesis" to 2-3 sentences and "summary" to 1-2 sentences — be complete but concise, since your entire response must fit and be valid JSON.

Respond with ONLY valid JSON (no markdown fences, no commentary) matching exactly this schema:
{
  "risk_detected": boolean,
  "confidence": "low" | "medium" | "high",
  "mechanism_hypothesis": string,
  "summary": string
}`

async function analyzeReactionRisk(drugX, reactionText, drugY, apiKey) {
  const userMsg = `Drug reacted to: ${drugX}\nReaction experienced: ${reactionText}\nNew drug being considered: ${drugY}\n\nIs there a plausible pharmacological reason ${drugY} could cause the same or a similar reaction?`

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1024,
      system: REACTION_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMsg }],
    }),
  })

  if (!res.ok) {
    const errText = await res.text()
    throw new Error(`Claude API error (${res.status}): ${errText.slice(0, 300)}`)
  }

  const data = await res.json()
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')

  try {
    let cleaned = text.trim()
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(json)?/i, '').replace(/```$/, '').trim()
    }
    return JSON.parse(cleaned)
  } catch {
    return {
      risk_detected: false,
      confidence: 'low',
      mechanism_hypothesis: '',
      summary: `Model response could not be parsed as JSON: ${text.slice(0, 300)}`,
    }
  }
}

const CROSS_REACTIVITY_GROUPS = [
  { name: 'Penicillins', drugs: ['penicillin', 'amoxicillin', 'ampicillin', 'piperacillin', 'oxacillin', 'nafcillin', 'dicloxacillin'] },
  { name: 'Cephalosporins', drugs: ['cephalexin', 'cefazolin', 'ceftriaxone', 'cefuroxime', 'cefdinir', 'cefepime', 'cefpodoxime', 'cefaclor'] },
  { name: 'Sulfonamide antibiotics', drugs: ['sulfamethoxazole', 'trimethoprim-sulfamethoxazole', 'bactrim', 'sulfasalazine', 'sulfadiazine'] },
  { name: 'NSAIDs', drugs: ['ibuprofen', 'naproxen', 'aspirin', 'celecoxib', 'diclofenac', 'indomethacin', 'ketorolac', 'meloxicam'] },
  { name: 'Macrolides', drugs: ['azithromycin', 'clarithromycin', 'erythromycin'] },
  { name: 'Fluoroquinolones', drugs: ['ciprofloxacin', 'levofloxacin', 'moxifloxacin', 'ofloxacin'] },
  { name: 'Tetracyclines', drugs: ['doxycycline', 'minocycline', 'tetracycline'] },
  { name: 'ACE inhibitors', drugs: ['lisinopril', 'enalapril', 'ramipril', 'benazepril', 'captopril'] },
  { name: 'Statins', drugs: ['atorvastatin', 'simvastatin', 'rosuvastatin', 'pravastatin', 'lovastatin'] },
  { name: 'Opioids', drugs: ['codeine', 'morphine', 'oxycodone', 'hydrocodone', 'tramadol', 'fentanyl'] },
]

// Known cross-reactivity risk between two DIFFERENT (but related) classes.
const RELATED_GROUP_RISK = [
  {
    groups: ['Penicillins', 'Cephalosporins'],
    note: 'Roughly 1-10% of people with a penicillin allergy also react to cephalosporins, due to a similar beta-lactam ring structure.',
  },
]

function groupsFor(drugName) {
  const lower = drugName.toLowerCase().trim()
  return CROSS_REACTIVITY_GROUPS.filter((g) => g.drugs.some((d) => lower.includes(d) || d.includes(lower))).map((g) => g.name)
}

function classifyCrossReactivity(drugX, drugY) {
  const groupsX = groupsFor(drugX)
  const groupsY = groupsFor(drugY)
  const shared = groupsX.filter((g) => groupsY.includes(g))
  if (shared.length) return { level: 'same_class', groups: shared }

  for (const rel of RELATED_GROUP_RISK) {
    const [g1, g2] = rel.groups
    if ((groupsX.includes(g1) && groupsY.includes(g2)) || (groupsX.includes(g2) && groupsY.includes(g1))) {
      return { level: 'related_class', groups: rel.groups, note: rel.note }
    }
  }
  return { level: 'no_class_match' }
}

async function checkReaction(drugX, reactionText, drugY, apiKey) {
  const classResult = classifyCrossReactivity(drugX, drugY)

  if (classResult.level === 'same_class') {
    return { status: 'same_class_risk', groups: classResult.groups }
  }
  if (classResult.level === 'related_class') {
    return { status: 'related_class_risk', groups: classResult.groups, note: classResult.note }
  }

  const labelBlocks = await getReactionSections(drugY)
  const terms = reactionText
    .split(/[,;]|\band\b/i)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 3)

  for (const block of labelBlocks) {
    const blockLower = block.toLowerCase()
    for (const term of terms) {
      const idx = blockLower.indexOf(term)
      if (idx !== -1) {
        const start = Math.max(0, idx - 150)
        const end = Math.min(block.length, idx + term.length + 150)
        return { status: 'reaction_listed', term, snippet: block.slice(start, end).trim() }
      }
    }
  }

  const hasKey = Boolean(apiKey && apiKey.trim())
  if (hasKey) {
    const analysis = await analyzeReactionRisk(drugX, reactionText, drugY, apiKey)
    return {
      status: analysis.risk_detected ? 'ai_possible_signal' : 'ai_no_signal',
      confidence: analysis.confidence,
      mechanism_hypothesis: analysis.mechanism_hypothesis || null,
      summary: analysis.summary || '',
    }
  }

  return { status: 'no_match_found' }
}

/* ---------------- Presentation: Interaction Screener ---------------- */

function statusMeta(status) {
  switch (status) {
    case 'known_interaction':
      return { label: 'Known Interaction (FDA Label)', cls: 'known' }
    case 'potential_novel_signal':
      return { label: 'Potential Novel Signal', cls: 'novel' }
    case 'no_signal_found':
      return { label: 'No Signal Found', cls: 'none' }
    case 'no_warning_found':
      return { label: 'No Interaction Warnings Found', cls: 'none' }
    case 'unanalyzed_literature':
      return { label: 'Literature Exists — Not Yet Analyzed', cls: 'novel' }
    default:
      return { label: 'Unknown', cls: 'none' }
  }
}

/* ---------------- Decorative cartoon icons ---------------- */
/* Both of these are drawn inline (no network calls), so they always render —
   no CORS, no proxy, no "no image available" states to worry about. Neither
   claims to be a real photo of any specific pill; they're purely decorative,
   grouped by broad drug category or by result mood. */

function classifyDrugCategory(drugName) {
  const groups = groupsFor(drugName)
  if (groups.some((g) => ['ACE inhibitors', 'Statins'].includes(g))) return 'cardiac'
  if (groups.some((g) => ['NSAIDs', 'Opioids'].includes(g))) return 'pain'
  if (groups.length > 0) return 'antibiotic'
  return 'generic'
}

function CategoryIcon({ drugName, size = 18 }) {
  const category = classifyDrugCategory(drugName)

  if (category === 'cardiac') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="category-icon">
        <path
          d="M12 20 C6 15 2 11 2 7.5 C2 4.9 4.1 3 6.6 3 C8.3 3 9.9 3.9 12 6.2 C14.1 3.9 15.7 3 17.4 3 C19.9 3 22 4.9 22 7.5 C22 11 18 15 12 20 Z"
          fill="#F3C6C6"
          stroke="#B3261E"
          strokeWidth="1.2"
        />
      </svg>
    )
  }
  if (category === 'pain') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="category-icon">
        <circle cx="12" cy="12" r="9" fill="#F7ECC8" stroke="#C8971F" strokeWidth="1.2" />
        <line x1="4" y1="12" x2="20" y2="12" stroke="#C8971F" strokeWidth="1.2" />
      </svg>
    )
  }
  if (category === 'antibiotic') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="category-icon">
        <g transform="rotate(-45 12 12)">
          <rect x="3" y="9" width="18" height="6" rx="3" fill="#CFE0D5" stroke="#2D4A36" strokeWidth="1.1" />
          <line x1="12" y1="9" x2="12" y2="15" stroke="#2D4A36" strokeWidth="1.1" />
          <rect x="3" y="9" width="9" height="6" rx="3" fill="#6FA37D" />
        </g>
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="category-icon">
      <g transform="rotate(-45 12 12)">
        <rect x="3" y="9" width="18" height="6" rx="3" fill="#E1EAE4" stroke="#7C8B81" strokeWidth="1.1" />
        <line x1="12" y1="9" x2="12" y2="15" stroke="#7C8B81" strokeWidth="1.1" />
        <rect x="3" y="9" width="9" height="6" rx="3" fill="#B7C6BC" />
      </g>
    </svg>
  )
}

function moodForClass(cls) {
  if (cls === 'known' || cls === 'related') return 'concerned'
  if (cls === 'novel') return 'curious'
  return 'calm'
}

function MoodMascot({ mood, size = 34 }) {
  if (mood === 'curious') {
    return (
      <svg width={size} height={(size * 100) / 100} viewBox="0 0 100 100" aria-hidden="true" className="mood-mascot">
        <rect x="10" y="15" width="80" height="70" rx="35" fill="#F7ECC8" stroke="#C8971F" strokeWidth="2" />
        <circle cx="35" cy="45" r="5" fill="#1F2F24" />
        <circle cx="65" cy="47" r="5" fill="#1F2F24" />
        <path d="M25 34 Q35 20 45 30" fill="none" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
        <line x1="55" y1="30" x2="75" y2="32" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
        <circle cx="50" cy="63" r="4" fill="none" stroke="#1F2F24" strokeWidth="3" />
      </svg>
    )
  }
  if (mood === 'concerned') {
    return (
      <svg width={size} height={(size * 100) / 100} viewBox="0 0 100 100" aria-hidden="true" className="mood-mascot">
        <rect x="10" y="15" width="80" height="70" rx="35" fill="#F6D9D6" stroke="#B3261E" strokeWidth="2" />
        <circle cx="35" cy="47" r="5" fill="#1F2F24" />
        <circle cx="65" cy="47" r="5" fill="#1F2F24" />
        <line x1="25" y1="36" x2="45" y2="26" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
        <line x1="55" y1="26" x2="75" y2="36" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
        <path d="M35 68 Q50 56 65 68" fill="none" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg width={size} height={(size * 100) / 100} viewBox="0 0 100 100" aria-hidden="true" className="mood-mascot">
      <rect x="10" y="15" width="80" height="70" rx="35" fill="#DCEBE1" stroke="#2F7A4F" strokeWidth="2" />
      <circle cx="35" cy="45" r="5" fill="#1F2F24" />
      <circle cx="65" cy="45" r="5" fill="#1F2F24" />
      <line x1="25" y1="30" x2="45" y2="28" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
      <line x1="55" y1="28" x2="75" y2="30" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
      <path d="M35 60 Q50 72 65 60" fill="none" stroke="#1F2F24" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

function PairCard({ pair }) {
  const meta = statusMeta(pair.status)
  return (
    <div className={`pair-card ${meta.cls}`}>
      <div className="pair-header">
        <h3>
          <span className="drug-chip">
            <CategoryIcon drugName={pair.drug_a} /> {pair.drug_a}
          </span>{' '}
          +{' '}
          <span className="drug-chip">
            <CategoryIcon drugName={pair.drug_b} /> {pair.drug_b}
          </span>
        </h3>
        <div className="header-right">
          <MoodMascot mood={moodForClass(meta.cls)} />
          <span className={`badge ${meta.cls}`}>{meta.label}</span>
        </div>
      </div>
      {pair.confidence && <p className="confidence">Confidence: {pair.confidence}</p>}
      <p className="summary">{pair.summary}</p>
      {pair.extraNote && <p className="extra-note">{pair.extraNote}</p>}
      {pair.mechanism_hypothesis && (
        <p className="mechanism">
          <strong>Mechanism hypothesis:</strong> {pair.mechanism_hypothesis}
        </p>
      )}
      <p className="source">Source: {pair.source}</p>
      {pair.evidence && pair.evidence.length > 0 && (
        <details>
          <summary>Supporting literature ({pair.evidence.length})</summary>
          <ul>
            {pair.evidence.map((e) => (
              <li key={e.pmid}>
                <a href={e.url} target="_blank" rel="noreferrer">
                  {e.title}
                </a>
                {e.journal && (
                  <span>
                    {' '}
                    — {e.journal}
                    {e.year ? ` (${e.year})` : ''}
                  </span>
                )}
                <p className="snippet">{e.snippet}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

/* ---------------- Presentation: Reaction Check ---------------- */

function reactionStatusMeta(status) {
  switch (status) {
    case 'same_class_risk':
      return { label: 'Same Drug Class — Cross-Reactivity Risk', cls: 'known' }
    case 'related_class_risk':
      return { label: 'Related Class — Possible Cross-Reactivity', cls: 'related' }
    case 'reaction_listed':
      return { label: 'This Reaction Is Listed for the New Drug', cls: 'novel' }
    case 'ai_possible_signal':
      return { label: 'Potential Risk (Claude Analysis)', cls: 'novel' }
    case 'ai_no_signal':
      return { label: 'No Signal Found (Claude Analysis)', cls: 'none' }
    case 'no_match_found':
      return { label: 'No Known Cross-Reactivity Found', cls: 'none' }
    default:
      return { label: 'Unknown', cls: 'none' }
  }
}

function ReactionCard({ result, drugX, drugY, reaction }) {
  const meta = reactionStatusMeta(result.status)
  let summary = ''
  if (result.status === 'same_class_risk') {
    summary = `You reported a reaction to ${drugX}, and ${drugY} is in the same drug class (${result.groups.join(
      ', '
    )}). People who react to one drug in a class often react to others in it too — this is a meaningful reason to loop in your prescriber or pharmacist before taking ${drugY}.`
  } else if (result.status === 'related_class_risk') {
    summary = `${drugX} and ${drugY} are in related-but-different drug classes (${result.groups.join(' / ')}). ${
      result.note
    } Worth mentioning your ${drugX} reaction before starting ${drugY}.`
  } else if (result.status === 'reaction_listed') {
    summary = `${drugY}'s FDA label lists "${result.term}" as a reported reaction or warning — the same type of reaction you had with ${drugX}. This doesn't confirm you'll react the same way, but it's worth flagging to whoever prescribes it.`
  } else if (result.status === 'ai_possible_signal' || result.status === 'ai_no_signal') {
    summary = result.summary
  } else {
    summary = `${drugY} isn't in the same or a related drug class as ${drugX}, and its FDA label doesn't list "${reaction}" as a reported reaction. No known cross-reactivity risk found — but allergic reactions can still be individual and unpredictable, so it's still worth mentioning your ${drugX} history to your prescriber or pharmacist.`
  }

  return (
    <div className={`pair-card ${meta.cls}`}>
      <div className="pair-header">
        <h3>
          <span className="drug-chip">
            <CategoryIcon drugName={drugX} /> {drugX}
          </span>{' '}
          →{' '}
          <span className="drug-chip">
            <CategoryIcon drugName={drugY} /> {drugY}
          </span>
        </h3>
        <div className="header-right">
          <MoodMascot mood={moodForClass(meta.cls)} />
          <span className={`badge ${meta.cls}`}>{meta.label}</span>
        </div>
      </div>
      {result.confidence && <p className="confidence">Confidence: {result.confidence}</p>}
      <p className="summary">{summary}</p>
      {result.mechanism_hypothesis && (
        <p className="mechanism">
          <strong>Mechanism hypothesis:</strong> {result.mechanism_hypothesis}
        </p>
      )}
      {result.snippet && (
        <details>
          <summary>FDA label excerpt</summary>
          <p className="snippet">{result.snippet}</p>
        </details>
      )}
      <p className="source">
        Source:{' '}
        {result.status === 'same_class_risk' || result.status === 'related_class_risk'
          ? 'Drug class reference'
          : result.status === 'ai_possible_signal' || result.status === 'ai_no_signal'
          ? 'Claude Analysis'
          : 'FDA Drug Label'}
      </p>
    </div>
  )
}

/* ---------------- Main App ---------------- */

export default function App() {
  const [mode, setMode] = useState('interactions') // 'interactions' | 'reaction'
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [keyMenuOpen, setKeyMenuOpen] = useState(false)

  // Interaction Screener state
  const [drugs, setDrugs] = useState([])
  const [input, setInput] = useState('')
  const [suggestions, setSuggestions] = useState([])
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState(null)
  const [results, setResults] = useState(null)
  const cacheRef = useRef({})

  // Reaction Check state
  const [rxDrugX, setRxDrugX] = useState('')
  const [rxDrugY, setRxDrugY] = useState('')
  const [rxReaction, setRxReaction] = useState('')
  const [rxSuggestionsX, setRxSuggestionsX] = useState([])
  const [rxSuggestionsY, setRxSuggestionsY] = useState([])
  const [rxLoading, setRxLoading] = useState(false)
  const [rxError, setRxError] = useState(null)
  const [rxResult, setRxResult] = useState(null)

  const addDrug = (name) => {
    const trimmed = name.trim()
    if (!trimmed) return
    if (drugs.some((d) => d.toLowerCase() === trimmed.toLowerCase())) return
    setDrugs([...drugs, trimmed])
    setInput('')
    setSuggestions([])
  }

  const removeDrug = (name) => setDrugs(drugs.filter((d) => d !== name))

  const handleInputChange = async (e) => {
    const value = e.target.value
    setInput(value)
    setSuggestions(await spellingSuggestions(value))
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      addDrug(input)
    }
  }

  const runScreen = async () => {
    if (drugs.length < 2) {
      setError('Add at least two drugs to screen for interactions.')
      return
    }
    setError(null)
    setLoading(true)
    setResults(null)
    try {
      const pairs = combinations(drugs)
      const out = []
      for (const [a, b] of pairs) {
        setProgress(`Screening ${a} + ${b}…`)
        out.push(await screenPair(a, b, apiKey.trim(), cacheRef))
      }
      setResults(out)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
      setProgress('')
    }
  }

  const handleRxXChange = async (e) => {
    const value = e.target.value
    setRxDrugX(value)
    setRxSuggestionsX(await spellingSuggestions(value))
  }

  const handleRxYChange = async (e) => {
    const value = e.target.value
    setRxDrugY(value)
    setRxSuggestionsY(await spellingSuggestions(value))
  }

  const runReactionCheck = async () => {
    if (!rxDrugX.trim() || !rxDrugY.trim() || !rxReaction.trim()) {
      setRxError('Fill in both drug names and the reaction you had.')
      return
    }
    setRxError(null)
    setRxLoading(true)
    setRxResult(null)
    try {
      const result = await checkReaction(rxDrugX.trim(), rxReaction.trim(), rxDrugY.trim(), apiKey.trim())
      setRxResult(result)
    } catch (err) {
      setRxError(err.message)
    } finally {
      setRxLoading(false)
    }
  }

  return (
    <div className="dashboard">
      <style>{CSS}</style>

      <header className="dashboard-header">
        <div className="header-inner">
          <div className="header-titles">
            {mode === 'interactions' ? (
              <>
                <h1>The Rx Responder</h1>
                <p className="tagline">
                  Checks FDA labeling and recent biomedical literature for documented and potential,
                  undocumented drug-drug interactions.
                </p>
              </>
            ) : (
              <>
                <h1>The Rx Responder</h1>
                <p className="tagline">
                  Had a bad reaction to a medication before? Check whether a new one could trigger
                  the same kind of reaction — via drug-class cross-reactivity and FDA label
                  warnings, no key required. Add an API key for Claude's broader pharmacological
                  reasoning on top of that.
                </p>
              </>
            )}
          </div>

          <div className="key-control">
            <button
              type="button"
              className={`key-control-toggle ${apiKey.trim() ? 'active' : ''}`}
              onClick={() => setKeyMenuOpen((v) => !v)}
              aria-expanded={keyMenuOpen}
            >
              {apiKey.trim() ? 'API Key Added' : 'Add API Key'}
            </button>

            {keyMenuOpen && (
              <div className="key-popover">
                <label htmlFor="apiKey">Anthropic API Key (optional)</label>
                <div className="key-row">
                  <input
                    id="apiKey"
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="sk-ant-..."
                    autoComplete="off"
                  />
                  <button type="button" onClick={() => setShowKey(!showKey)}>
                    {showKey ? 'Hide' : 'Show'}
                  </button>
                </div>
                <p className="key-popover-note">
                  Without a key you still get full FDA-label interaction checks and PubMed
                  literature lookups for free on the Interaction Screener tab, and full drug-class
                  and label-based checks on the Reaction Check tab. Adding a key additionally
                  unlocks Claude's deeper analysis on both tabs — literature review for
                  undocumented interactions, and broader pharmacological reasoning for reaction
                  risk. Kept only in this page's memory — visible in your browser's network
                  requests, so don't share this tab or screen with anyone you wouldn't hand the
                  key to directly.
                </p>
              </div>
            )}
          </div>
        </div>

        <div className="mode-tabs">
          <button
            type="button"
            className={`mode-tab ${mode === 'interactions' ? 'active' : ''}`}
            onClick={() => setMode('interactions')}
          >
            Interaction Screener
          </button>
          <button
            type="button"
            className={`mode-tab ${mode === 'reaction' ? 'active' : ''}`}
            onClick={() => setMode('reaction')}
          >
            Reaction Check
          </button>
        </div>
      </header>

      {mode === 'interactions' ? (
        <div className="dashboard-body">
          <aside className="left-panel">
            <div className="disclaimer">
              <strong>Prototype — not a medical device.</strong> Not FDA-cleared clinical decision
              support. "Potential novel signal" results are AI-generated hypotheses from literature
              co-occurrence, not verified interactions. Confirm with a pharmacist or a maintained
              clinical interaction database before acting on any output.
            </div>

            <div className="input-section">
              <label className="input-section-label" htmlFor="drugInput">
                Patient Medication List
              </label>
              <div className="input-row">
                <input
                  id="drugInput"
                  type="text"
                  value={input}
                  placeholder="Type a drug name and press Enter (e.g. warfarin)"
                  onChange={handleInputChange}
                  onKeyDown={handleKeyDown}
                />
                <button onClick={() => addDrug(input)}>Add</button>
              </div>

              {suggestions.length > 0 && (
                <ul className="suggestions">
                  {suggestions.map((s) => (
                    <li key={s} onClick={() => addDrug(s)}>
                      <CategoryIcon drugName={s} />
                      {s}
                    </li>
                  ))}
                </ul>
              )}

              <div className="chips">
                {drugs.map((d) => (
                  <span className="chip" key={d}>
                    {d}
                    <button onClick={() => removeDrug(d)} aria-label={`Remove ${d}`}>
                      ×
                    </button>
                  </span>
                ))}
              </div>

              <button className="screen-btn" onClick={runScreen} disabled={loading || drugs.length < 2}>
                {loading ? (
                  <>
                    <span className="spinner" />
                    {progress || 'Screening…'}
                  </>
                ) : (
                  'Screen for Interactions'
                )}
              </button>
              {error && <p className="error">{error}</p>}
            </div>
          </aside>

          <main className="right-panel">
            <div className="results-header">
              <h2>Analysis Results</h2>
              <p className="results-subtext">
                Each pair is checked against FDA label data first — you'll get a clear answer
                right away either way. Add an API key any time for Claude's deeper literature
                analysis on top of that.
              </p>
            </div>

            {!results && (
              <div className="empty-state">
                <p>
                  Add at least two drugs on the left, then click "Screen for Interactions" —
                  results will appear here. Works immediately with no API key (FDA label +
                  literature lookup); add a key up top for Claude's deeper analysis too.
                </p>
              </div>
            )}

            {results && (
              <div className="results">
                {results.length === 0 ? (
                  <p>No pairs to display.</p>
                ) : (
                  results.map((p) => <PairCard key={`${p.drug_a}-${p.drug_b}`} pair={p} />)
                )}
              </div>
            )}
          </main>
        </div>
      ) : (
        <div className="dashboard-body">
          <aside className="left-panel">
            <div className="disclaimer">
              <strong>Prototype — not a medical device.</strong> Cross-reactivity is checked
              against a curated list of well-known drug classes plus FDA label text — it is not
              exhaustive. Always tell your prescriber or pharmacist about a past reaction before
              starting a new drug, regardless of what this shows.
            </div>

            <div className="input-section">
              <label className="input-section-label" htmlFor="rxDrugX">
                Drug you had a reaction to
              </label>
              <input
                id="rxDrugX"
                type="text"
                className="rx-input"
                value={rxDrugX}
                placeholder="e.g. amoxicillin"
                onChange={handleRxXChange}
              />
              {rxSuggestionsX.length > 0 && (
                <ul className="suggestions">
                  {rxSuggestionsX.map((s) => (
                    <li
                      key={s}
                      onClick={() => {
                        setRxDrugX(s)
                        setRxSuggestionsX([])
                      }}
                    >
                      <CategoryIcon drugName={s} />
                      {s}
                    </li>
                  ))}
                </ul>
              )}

              <label className="input-section-label rx-label-spaced" htmlFor="rxReaction">
                What reaction did you have?
              </label>
              <input
                id="rxReaction"
                type="text"
                className="rx-input"
                value={rxReaction}
                placeholder="e.g. rash, hives, swelling, nausea"
                onChange={(e) => setRxReaction(e.target.value)}
              />
              <p className="hint">Separate multiple symptoms with commas.</p>

              <label className="input-section-label rx-label-spaced" htmlFor="rxDrugY">
                Drug you're about to take
              </label>
              <input
                id="rxDrugY"
                type="text"
                className="rx-input"
                value={rxDrugY}
                placeholder="e.g. cephalexin"
                onChange={handleRxYChange}
              />
              {rxSuggestionsY.length > 0 && (
                <ul className="suggestions">
                  {rxSuggestionsY.map((s) => (
                    <li
                      key={s}
                      onClick={() => {
                        setRxDrugY(s)
                        setRxSuggestionsY([])
                      }}
                    >
                      <CategoryIcon drugName={s} />
                      {s}
                    </li>
                  ))}
                </ul>
              )}

              <button className="screen-btn rx-screen-btn" onClick={runReactionCheck} disabled={rxLoading}>
                {rxLoading ? (
                  <>
                    <span className="spinner" />
                    Checking…
                  </>
                ) : (
                  'Check for Cross-Reactivity'
                )}
              </button>
              {rxError && <p className="error">{rxError}</p>}
            </div>
          </aside>

          <main className="right-panel">
            <div className="results-header">
              <h2>Reaction Check Result</h2>
              <p className="results-subtext">
                Checks drug-class cross-reactivity (e.g. penicillin ↔ cephalosporin) and whether
                the new drug's FDA label lists the same reaction you described — no API key
                needed. Add a key (top right) for Claude to also reason about broader
                pharmacological links when those two checks come up empty.
              </p>
            </div>

            {!rxResult && (
              <div className="empty-state">
                <p>
                  Fill in the drug you reacted to, what happened, and the new drug on the left,
                  then click "Check for Cross-Reactivity."
                </p>
              </div>
            )}

            {rxResult && (
              <div className="results">
                <ReactionCard result={rxResult} drugX={rxDrugX.trim()} drugY={rxDrugY.trim()} reaction={rxReaction.trim()} />
              </div>
            )}
          </main>
        </div>
      )}
    </div>
  )
}

const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Merriweather:wght@400;700;900&family=Lora:ital,wght@0,400;0,500;0,600;1,400&family=Inter:wght@400;500;600;700;800&display=swap');

* { box-sizing: border-box; }

html, body, #root {
  margin: 0;
  padding: 0;
  min-height: 100vh;
  width: 100%;
  max-width: none;
  display: block;
  place-items: unset;
}

body {
  background: #F0F4F1;
  font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  color: #1F2F24;
}

h1, h2, h3 {
  font-family: 'Merriweather', Georgia, 'Times New Roman', serif;
}

/* ---------- Shell ---------- */

.dashboard { min-height: 100vh; width: 100%; display: flex; flex-direction: column; }

.dashboard-header {
  background: #2D4A36;
  padding: 24px 40px 0;
  box-shadow: 0 2px 10px rgba(31, 47, 36, 0.2);
  position: relative;
  z-index: 20;
}
.header-inner {
  max-width: 1180px;
  margin: 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding-bottom: 20px;
}
.header-titles { min-width: 0; }
.dashboard-header h1 {
  color: #F4F8F5;
  font-size: 1.5rem;
  font-weight: 700;
  margin: 0 0 6px;
  letter-spacing: -0.01em;
}
.dashboard-header .tagline {
  color: #CFE0D5;
  margin: 0;
  font-size: 0.9rem;
  line-height: 1.5;
  max-width: 600px;
  font-family: 'Lora', Georgia, serif;
}

/* ---------- Mode tabs ---------- */

.mode-tabs {
  max-width: 1180px;
  margin: 0 auto;
  display: flex;
  gap: 4px;
}
.mode-tab {
  background: transparent;
  color: #CFE0D5;
  border: none;
  border-radius: 10px 10px 0 0;
  padding: 12px 20px;
  font-size: 0.9rem;
  font-weight: 600;
  font-family: 'Lora', Georgia, serif;
}
.mode-tab:hover:not(:disabled) { background: rgba(255, 255, 255, 0.1); color: #ffffff; transform: none; box-shadow: none; }
.mode-tab.active { background: #F0F4F1; color: #1F2F24; }
.mode-tab:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(207, 224, 213, 0.6); }

/* ---------- Header key control (tucked-away, not a modal) ---------- */

.key-control { position: relative; flex-shrink: 0; }
.key-control-toggle {
  background: rgba(255, 255, 255, 0.12);
  color: #F4F8F5;
  border: 1.5px solid rgba(255, 255, 255, 0.35);
  padding: 8px 14px;
  font-size: 0.82rem;
  font-weight: 600;
  white-space: nowrap;
}
.key-control-toggle:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.2);
  transform: none;
  box-shadow: none;
}
.key-control-toggle.active {
  background: #1F2F24;
  border-color: #1F2F24;
  color: #ffffff;
}
.key-control-toggle:focus-visible { outline: none; border-color: #CFE0D5; box-shadow: 0 0 0 3px rgba(207, 224, 213, 0.5); }

.key-popover {
  position: absolute;
  top: calc(100% + 10px);
  right: 0;
  width: 320px;
  background: #ffffff;
  border: 1px solid #D1DDD6;
  border-radius: 14px;
  box-shadow: 0 16px 36px -8px rgba(31, 47, 36, 0.28);
  padding: 18px;
  text-align: left;
  z-index: 30;
}
.key-popover label {
  font-weight: 700;
  font-size: 0.8rem;
  color: #1F2F24;
  display: block;
  margin-bottom: 8px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.key-popover .key-row { margin-bottom: 10px; }
.key-popover-note { font-size: 0.76rem; color: #4C5F52; line-height: 1.55; margin: 0; }

.dashboard-body {
  flex: 1;
  max-width: 1180px;
  width: 100%;
  margin: 0 auto;
  padding: 28px 40px 56px;
  display: grid;
  grid-template-columns: 360px 1fr;
  gap: 24px;
  align-items: start;
}

@media (max-width: 900px) {
  .dashboard-header { padding: 22px 20px 0; }
  .dashboard-body { grid-template-columns: 1fr; padding: 20px 20px 40px; }
}

/* ---------- Left column: shared "panel card" look ---------- */

.left-panel { display: flex; flex-direction: column; gap: 18px; }

.disclaimer,
.input-section {
  background: #E1EAE4;
  border: 1px solid #D1DDD6;
  border-radius: 16px;
  box-shadow: 0 2px 4px rgba(31, 47, 36, 0.06), 0 14px 32px -10px rgba(31, 47, 36, 0.18);
  padding: 18px 20px;
}

.input-row {
  display: flex;
  align-items: stretch;
  gap: 10px;
}
.input-row input { flex: 1; width: 100%; }
.input-row button { flex-shrink: 0; padding: 11px 22px; }

.disclaimer {
  background: #FBEFDA;
  border-color: #E3C27A;
  font-size: 0.83rem;
  line-height: 1.6;
  color: #6B5100;
}
.disclaimer strong { color: #5A4000; }

.input-section-label {
  font-weight: 700;
  font-size: 0.83rem;
  color: #1F2F24;
  display: block;
  margin-bottom: 10px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.rx-label-spaced { margin-top: 18px; }
.hint { font-size: 0.78rem; color: #4C5F52; margin: 6px 0 0; }
.key-row { display: flex; gap: 8px; }
.key-row input { font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 0.88rem; }

/* ---------- Accessible form controls ---------- */

input[type='text'], input[type='password'] {
  flex: 1;
  padding: 11px 14px;
  border: 2px solid #9BB3A2;
  border-radius: 10px;
  font-size: 0.95rem;
  font-family: 'Inter', system-ui, sans-serif;
  color: #1F2F24;
  outline: none;
  background: #fff;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.rx-input { width: 100%; }
input[type='text']:focus, input[type='password']:focus {
  border-color: #2D4A36;
  box-shadow: 0 0 0 3px rgba(45, 74, 54, 0.22);
}
input[type='text']::placeholder, input[type='password']::placeholder { color: #6E8377; }
input:disabled { background: #EAF0EB; color: #6E8377; border-color: #CBDBD0; }

button {
  padding: 11px 18px;
  border-radius: 10px;
  border: 2px solid transparent;
  background: #2D4A36;
  color: #ffffff;
  cursor: pointer;
  font-size: 0.92rem;
  font-weight: 600;
  font-family: 'Inter', system-ui, sans-serif;
  transition: transform 0.12s ease, box-shadow 0.12s ease, background 0.15s ease;
}
button:hover:not(:disabled) { background: #24392C; transform: translateY(-1px); box-shadow: 0 4px 10px rgba(31, 47, 36, 0.25); }
button:focus-visible { outline: none; border-color: #7FA98F; box-shadow: 0 0 0 3px rgba(127, 169, 143, 0.4); }
button:disabled { background: rgba(45, 74, 54, 0.35); color: rgba(255, 255, 255, 0.75); cursor: not-allowed; transform: none; box-shadow: none; }

.suggestions {
  list-style: none;
  margin: 8px 0 0;
  padding: 6px;
  border: 2px solid #D1DDD6;
  border-radius: 10px;
  max-height: 160px;
  overflow-y: auto;
  background: #fff;
  box-shadow: 0 4px 14px rgba(31, 47, 36, 0.1);
}
.suggestions li { display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: pointer; border-radius: 6px; font-size: 0.9rem; color: #1F2F24; }
.pill-icon { flex-shrink: 0; }
.suggestions li:hover { background: #E1EAE4; color: #2D4A36; }

.chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0; }
.chip {
  background: #DCEBE0;
  color: #24392C;
  border: 1px solid #B6D2C0;
  border-radius: 999px;
  padding: 7px 8px 7px 14px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.88rem;
  font-weight: 600;
}
.chip button {
  background: rgba(36, 57, 44, 0.12);
  border: none;
  color: #24392C;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-size: 0.85rem;
  line-height: 1;
}
.chip button:hover { background: rgba(36, 57, 44, 0.22); transform: none; box-shadow: none; }

.screen-btn {
  margin-top: 6px;
  width: 100%;
  padding: 15px;
  font-size: 1rem;
  font-weight: 700;
  letter-spacing: 0.01em;
  background: #2D4A36;
  box-shadow: 0 6px 16px -4px rgba(45, 74, 54, 0.45);
}
.screen-btn:hover:not(:disabled) {
  background: #24392C;
  box-shadow: 0 8px 20px -4px rgba(45, 74, 54, 0.55);
}
.screen-btn:disabled { box-shadow: none; }
.rx-screen-btn { margin-top: 16px; }

.spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.5);
  border-top-color: #fff;
  border-radius: 50%;
  margin-right: 8px;
  vertical-align: -2px;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.error {
  color: #7A1B2B;
  margin-top: 10px;
  font-size: 0.88rem;
  background: #FBE3E6;
  border: 1.5px solid #B3261E;
  border-radius: 8px;
  padding: 8px 12px;
}

/* ---------- Right column: results ---------- */

.right-panel { display: flex; flex-direction: column; gap: 16px; min-height: 400px; }

.results-header {
  background: #E1EAE4;
  border: 1px solid #D1DDD6;
  border-radius: 16px;
  padding: 20px 24px;
  box-shadow: 0 2px 4px rgba(31, 47, 36, 0.06), 0 14px 32px -10px rgba(31, 47, 36, 0.18);
}
.results-header h2 { margin: 0 0 6px; font-size: 1.2rem; font-weight: 700; color: #1F2F24; }
.results-subtext { margin: 0; font-size: 0.87rem; color: #4C5F52; line-height: 1.5; font-family: 'Lora', Georgia, serif; }

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  background: #E1EAE4;
  border: 2px dashed #B6C9BC;
  border-radius: 16px;
  padding: 60px 30px;
  color: #4C5F52;
  font-size: 0.92rem;
  line-height: 1.6;
  min-height: 280px;
}
.empty-icon { font-size: 2.2rem; margin-bottom: 12px; }

.results { display: flex; flex-direction: column; gap: 16px; }

.pair-card {
  border-radius: 16px;
  padding: 20px 24px;
  box-shadow: 0 2px 4px rgba(31, 47, 36, 0.06), 0 14px 32px -10px rgba(31, 47, 36, 0.18);
  animation: fadeIn 0.25s ease;
  border: 2px solid transparent;
}
@keyframes fadeIn {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

.pair-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 10px; }
.pair-header h3 { margin: 0; font-size: 1.08rem; font-weight: 700; color: #1F2F24; }
.header-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.drug-chip { display: inline-flex; align-items: center; gap: 4px; vertical-align: middle; }
.category-icon { flex-shrink: 0; vertical-align: middle; }
.mood-mascot { flex-shrink: 0; }

/* Refined clinical severity states: solid pastel fill + matching dark border, WCAG AA text. */
.badge { font-size: 0.72rem; padding: 5px 12px; border-radius: 999px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; font-family: 'Inter', system-ui, sans-serif; }

/* High risk — soft rose / dark red border / crimson text */
.pair-card.known { background: #FBE3E6; border-color: #B3261E; }
.badge.known { background: #F5CDD2; color: #8E1B2E; }

/* Medium risk — warm peach/amber / gold border / amber text */
.pair-card.novel { background: #FCEFD9; border-color: #C99A2E; }
.badge.novel { background: #F8E1AE; color: #7A5B00; }

/* Medium risk (related-class variant) — same family, slightly warmer */
.pair-card.related { background: #FBE9D6; border-color: #C2701D; }
.badge.related { background: #F6D6B0; color: #8A4B10; }

/* Clear — gentle mint / deep forest green border / dark green text */
.pair-card.none { background: #DFF3E6; border-color: #1F5D3A; }
.badge.none { background: #C3E7D1; color: #163D26; }

.confidence {
  display: inline-block;
  font-size: 0.78rem;
  font-weight: 600;
  color: #24392C;
  background: rgba(255, 255, 255, 0.65);
  border-radius: 999px;
  padding: 3px 10px;
  margin-bottom: 10px;
  font-family: 'Inter', system-ui, sans-serif;
}

.summary { margin: 6px 0 12px; line-height: 1.6; color: #1F2F24; font-size: 0.96rem; font-family: 'Inter', system-ui, sans-serif; }
.extra-note {
  font-size: 0.83rem;
  color: #4C5F52;
  margin: 0 0 12px;
  padding-top: 10px;
  border-top: 1px dashed rgba(31, 47, 36, 0.15);
  font-family: 'Inter', system-ui, sans-serif;
}
.mechanism {
  font-size: 0.89rem;
  color: #24392C;
  line-height: 1.6;
  margin: 0 0 12px;
  background: rgba(255, 255, 255, 0.6);
  border-radius: 10px;
  padding: 12px 14px;
  font-family: 'Inter', system-ui, sans-serif;
}
.mechanism strong { font-family: 'Merriweather', Georgia, serif; }
.source { font-size: 0.8rem; color: #4C5F52; margin: 0; font-weight: 600; font-family: 'Inter', system-ui, sans-serif; }

details { margin-top: 12px; font-size: 0.85rem; font-family: 'Inter', system-ui, sans-serif; }
details summary { cursor: pointer; color: #1F5D3A; font-weight: 700; }
details ul { padding-left: 18px; margin: 8px 0 0; }
details li { margin-bottom: 10px; }
details a { color: #1F5D3A; text-decoration: underline; }
details a:hover { color: #163D26; }
.snippet { color: #24392C; font-style: italic; margin: 4px 0 0; font-size: 0.85rem; }
`