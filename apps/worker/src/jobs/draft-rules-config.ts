// The wording the post-draft rules (draft-rules.ts) work with. Add an item or a phrase here, not in the rules.
// General clinical-research terms only: no study, product, sponsor, country or sample-document wording.
// A rule changes a draft only when the sources state the evidence. A phrase that could mean something else does
// not belong here: an unclear case must leave the text as drafted.

/** An item a study can do without. Its [TBD] becomes "Not applicable" only when a source says the study has none. */
export interface StudyItem {
  /** Names the item in the prompt and in the text written ("this study has no <label>"). */
  label: string
  /** How the item is named in a [TBD] and in the sources (regex source, case-insensitive). */
  term:  string
}

export const ITEMS_A_STUDY_CAN_LACK: readonly StudyItem[] = [
  { label: 'independent data monitoring committee', term: String.raw`(?:(?:independent\s+)?data\s+(?:and\s+)?(?:safety\s+)?monitoring\s+(?:committee|board)|I?DMC|DSMB)(?:\s*\((?:I?DMC|DSMB)\))?(?:\s*(?:/|or)\s*(?:I?DMC|DSMB))?` },
  { label: 'pharmacokinetic sampling',              term: String.raw`(?:pharmacokinetic|PK)\s+(?:blood\s+)?(?:sampl(?:es?|ing)|assessments?|analys[ie]s)` },
  { label: 'dose titration',                        term: String.raw`dose\s+titrations?` },
  { label: 'long-term follow-up',                   term: String.raw`long[\s-]term\s+follow[\s-]?up` },
]

/** A "the study has no …" sentence with any of these is about another study or only part of this one, or is not a
 *  settled fact. It proves nothing about this study as a whole, so the [TBD] stays. */
export const NOT_THIS_WHOLE_STUDY = String.raw`\b(?:previous|prior|earlier|other\s+stud|another|published|literature|additional|further|except|unless|if|until|before|after|beyond|only|part\s+[A-Z\d]|cohort|phase\s+(?:I|\d)\w*\s+part)`
export const NOT_SETTLED = String.raw`\b(?:currently|at\s+(?:this|the\s+(?:present|current))\s+(?:time|stage|point)|at\s+present|presently|for\s+now|so\s+far|as\s+yet|not\s+yet|to\s+date|tbd|tbc|to\s+be\s+(?:confirmed|determined|decided|defined|agreed|discussed)|pending|under\s+(?:discussion|review|consideration)|may|might|could|possibly|probably|likely|unclear|unknown|assum\w+|propos\w+|consider\w*|whether)\b|\?`

/** Items a study with a marketed product covers with the approved product information, unless a source gives the item
 *  itself (its version, edition or date). A DSUR is not one of them:
 *  ICH E2F also asks for it when a marketed product is under further study. */
export const MARKETED_PRODUCT_ITEMS: readonly StudyItem[] = [
  { label: "Investigator's Brochure",      term: String.raw`investigator(?:['’]?s|s['’])?\s+brochure(?:\s*\(IB\))?|\bIB` },
  { label: 'Reference Safety Information', term: String.raw`reference\s+safety\s+information(?:\s*\(RSI\))?` },
]
export const MARKETED_PRODUCT_REASON = 'Not applicable — marketed product; the approved product information applies'

/** A source stating that this study's own product is marketed. {product} is the study product, or its name when known. */
export const MARKETED_PRODUCT_STATEMENTS: readonly string[] = [
  String.raw`\b(?:study|trial)\s+(?:was|is|will\s+be)\s+(?:performed|conducted|done)\s+(?:on|with|using)\s+an?\s+(?:(?:now|already|currently)\s+)?(?:marketed|authori[sz]ed|licensed)\s+(?:medicinal\s+)?product\b`,
  String.raw`{product}\s+(?:is|was)\s+an?\s+(?:(?:now|already|currently)\s+)?(?:marketed|authori[sz]ed|licensed)\s+(?:medicinal\s+)?product\b`,
  String.raw`{product}\s+(?:is|has\s+been)\s+(?:(?:now|already|currently)\s+)?marketed\b`,
  String.raw`{product}\s+(?:has|holds)\s+an?\s+(?:valid\s+)?marketing\s+authori[sz]ation\b`,
]
export const STUDY_PRODUCT = String.raw`\b(?:investigational\s+(?:medicinal\s+)?product|study\s+(?:product|drug|medication)|IMP)(?:\s*\(IMP\))?`

/** Anything here, in any evidence source, means the approved product information may not be enough: the rule is skipped. */
export const NOT_CLEARLY_MARKETED = String.raw`\bfirst[\s-]in[\s-]human\b|\bunapproved\b|\boff[\s-]label\b|\bnew\s+(?:molecular|chemical)\s+entity\b|\b(?:new|unapproved)\s+(?:indication|formulation|dosage\s+form|route\s+of\s+administration)\b|\bnot\s+(?:yet\s+)?(?:been\s+)?(?:marketed|licensed|authori[sz]ed\s+for)\b`

/** Marks a sponsor puts in place of a removed value. `otherMeanings`: the abbreviation's clinical use, where it is no mark. */
export const REDACTION_MARKS: ReadonlyArray<{ mark: string; otherMeanings: string }> = [
  { mark: 'PPD', otherMeanings: String.raw`tubercul|mantoux|purified\s+protein|\bTB\b|\bskin\s+test|postpartum|packs?\s+per\s+day` },
  { mark: 'CCI', otherMeanings: String.raw`charlson|comorbidity|chronic\s+constriction` },
]

/** Study events that can only be dated once they have happened. */
export const COMPLETED_EVENT_VERBS = 'approved|granted|obtained|signed|started|initiated|completed|closed|locked|finali[sz]ed|enrolled|randomi[sz]ed|dosed|registered|submitted|terminated'
/** A sentence with any of these is about a plan, a condition or a cut-off: its dates are never reported. */
export const PLANNED_WORDS = String.raw`plan(?:s|ned|ning)?|will|shall|would|should|may|might|can|could|must|to\s+be|expect(?:s|ed)?|anticipat(?:e|es|ed)|estimat(?:e|es|ed)|project(?:ed|ion)|schedul(?:e|ed)|target(?:ed)?|propos(?:e|ed)|intend(?:s|ed)?|forecast|due|tentative(?:ly)?|provisional(?:ly)?|prospective(?:ly)?|until|before|after|once|if|when|unless|cut[\s-]?offs?`
/** A sentence about this document itself, which is dated the day it is drafted. */
export const THIS_DOCUMENT_WORDS = String.raw`version|draft(?:ed|ing)?|this\s+(?:document|protocol|report|synopsis|plan|brochure|amendment)|amendment|revision|document|effective`
