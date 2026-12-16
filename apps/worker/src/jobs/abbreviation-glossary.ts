// Abbreviations for the finishing pass (finishing.ts), agreed 2026-11-27: the drafter is told to spell out each
// abbreviation at first use, and anything it misses that is listed here is spelled out by code at its first use.
//
//   COMMON_ABBREVIATIONS — known to every reader; never need a full form.
//   STANDARD_GLOSSARY    — standard full forms in clinical / regulatory writing. Only unambiguous ones.
//   MEANINGS_BY_FIELD    — abbreviations that mean different things in different fields. One is used only when the
//                          document's own evidence writes exactly one of the full forms; otherwise it is reported.
//   NOT_ABBREVIATIONS    — words written in capitals that are not abbreviations.
//
// A definition in the document's own evidence sources ("full form (ABC)") comes before all of these (finishing.ts),
// so a study's own abbreviations need no entry here.
// To extend (e.g. the SME's list): add entries here; keys are the abbreviation exactly as written.

export const COMMON_ABBREVIATIONS: ReadonlySet<string> = new Set([
  'US', 'USA', 'UK', 'EU', 'FDA', 'EMA', 'WHO', 'HIV', 'AIDS', 'DNA', 'RNA', 'URL',
])

export const STANDARD_GLOSSARY: Readonly<Record<string, string>> = {
  // Safety
  AE:     'adverse event',
  SAE:    'serious adverse event',
  TEAE:   'treatment-emergent adverse event',
  SUSAR:  'suspected unexpected serious adverse reaction',
  AESI:   'adverse event of special interest',
  DLT:    'dose-limiting toxicity',
  MTD:    'maximum tolerated dose',
  CTCAE:  'Common Terminology Criteria for Adverse Events',
  DILI:   'drug-induced liver injury',
  // Oncology efficacy
  RECIST: 'Response Evaluation Criteria in Solid Tumors',
  OS:     'overall survival',
  PFS:    'progression-free survival',
  ORR:    'objective response rate',
  CBR:    'clinical benefit rate',
  DOR:    'duration of response',
  TTP:    'time to progression',
  ECOG:   'Eastern Cooperative Oncology Group',
  PS:     'performance status',
  SCLC:   'small cell lung cancer',
  NSCLC:  'non-small cell lung cancer',
  NCI:    'National Cancer Institute',
  EORTC:  'European Organisation for Research and Treatment of Cancer',
  CNS:    'central nervous system',
  LDH:    'lactate dehydrogenase',
  // Pathology & diagnostics
  IHC:    'immunohistochemistry',
  // Statistics
  CI:     'confidence interval',
  ITT:    'intention-to-treat',
  SAP:    'statistical analysis plan',
  // Committees, conduct and documents
  IDMC:   'Independent Data Monitoring Committee',
  DSMB:   'Data and Safety Monitoring Board',
  IRB:    'Institutional Review Board',
  IEC:    'Independent Ethics Committee',
  GCP:    'Good Clinical Practice',
  ICH:    'International Council for Harmonisation',
  ICF:    'informed consent form',
  CRF:    'case report form',
  CRO:    'contract research organisation',
  CSR:    'clinical study report',
  IB:     'Investigator’s Brochure',
  IMP:    'investigational medicinal product',
  PRO:    'patient-reported outcome',
  // Regulatory
  IND:    'Investigational New Drug',
  NCT:    'National Clinical Trial',
  CTA:    'Clinical Trial Application',
  CFR:    'Code of Federal Regulations',
  GDPR:   'General Data Protection Regulation',
  // Laboratory and imaging
  CT:     'computed tomography',
  MRI:    'magnetic resonance imaging',
  PET:    'positron emission tomography',
  ECG:    'electrocardiogram',
  ULN:    'upper limit of normal',
  ALT:    'alanine aminotransferase',
  AST:    'aspartate aminotransferase',
  HBV:    'hepatitis B virus',
  HCV:    'hepatitis C virus',
  FSH:    'follicle-stimulating hormone',
  TSH:    'thyroid-stimulating hormone',
  PK:     'pharmacokinetics',
  // General
  BMI:    'body mass index',
  EDC:    'electronic data capture',
  IMPD:   'investigational medicinal product dossier',
  SOP:    'standard operating procedure',
  VAS:    'visual analogue scale',
  QA:     'quality assurance',
  QC:     'quality control',
  LOCF:   'last observation carried forward',
  BUN:    'blood urea nitrogen',
  COPD:   'chronic obstructive pulmonary disease',
  LVEF:   'left ventricular ejection fraction',
  // Committees, agencies and rules (2026-12-16: these were reported as undefined)
  WMA:    'World Medical Association',
  CIOMS:  'Council for International Organizations of Medical Sciences',
  ICMJE:  'International Committee of Medical Journal Editors',
  ICMR:   'Indian Council of Medical Research',
  CDSCO:  'Central Drugs Standard Control Organisation',
  DCGI:   'Drugs Controller General of India',
  CTRI:   'Clinical Trials Registry – India',
  DPDPA:  'Digital Personal Data Protection Act',
  PMDA:   'Pharmaceuticals and Medical Devices Agency',
  ANVISA: 'Brazilian Health Regulatory Agency',
  DMC:    'Data Monitoring Committee',
  // Study conduct
  GMP:    'Good Manufacturing Practice',
  SDV:    'source data verification',
  IVRS:   'interactive voice response system',
  IWRS:   'interactive web response system',
  TMF:    'trial master file',
  ISF:    'investigator site file',
  DSUR:   'development safety update report',
  LAR:    'legally acceptable representative',
  // Clinical
  TB:     'tuberculosis',
  NSAID:  'non-steroidal anti-inflammatory drug',
  NYHA:   'New York Heart Association',
  T2DM:   'type 2 diabetes mellitus',
  EGFR:   'epidermal growth factor receptor',
  AUC:    'area under the concentration-time curve',
  IQR:    'interquartile range',
  SBP:    'systolic blood pressure',
  DBP:    'diastolic blood pressure',
  LFT:    'liver function test',
  CBC:    'complete blood count',
  FBC:    'full blood count',
  GI:     'gastrointestinal',
  UPT:    'urine pregnancy test',
  BID:    'twice daily',
  TID:    'three times daily',
  QD:     'once daily',
}

export const MEANINGS_BY_FIELD: Readonly<Record<string, readonly string[]>> = {
  ADC:  ['antibody-drug conjugate', 'apparent diffusion coefficient'],
  ATA:  ['anti-therapeutic antibody', 'American Thyroid Association'],
  DLL3: ['Delta-Like Protein 3', 'delta-like ligand 3'],
  HR:   ['hazard ratio', 'heart rate'],
  MI:   ['myocardial infarction', 'multiple imputation'],
  PBD:  ['pyrrolobenzodiazepine', 'peroxisome biogenesis disorder'],
  PCI:  ['prophylactic cranial irradiation', 'percutaneous coronary intervention'],
  PD:   ['pharmacodynamics', 'progressive disease'],
  PR:   ['partial response', 'pulse rate'],
  RA:   ['rheumatoid arthritis', 'regulatory authority'],
  SD:   ['standard deviation', 'stable disease'],
}

/** Also any run of X ("XXXX"), a placeholder. */
export const NOT_ABBREVIATIONS: ReadonlySet<string> = new Set([
  'DRAFT', 'FINAL', 'CONFIDENTIAL', 'NOTE', 'SIGN', 'MD', 'MBBS', 'PDF', 'TIFF', 'JPEG', 'PNG',
  // Names: software, an ECG interval, the data-integrity principles ("ALCOA+").  ID: known to every reader.
  'SAS', 'SPSS', 'NONMEM', 'QT', 'ALCOA', 'ID',
])
