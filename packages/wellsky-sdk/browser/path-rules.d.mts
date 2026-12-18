export type PathFundedServiceType =
  | "Re-engagement"
  | "Screening"
  | "Clinical assessment"
  | "Habilitation/rehabilitation"
  | "Community Mental Health"
  | "Substance Use Treatment"
  | "Case management"
  | "Residential supportive services"
  | "Housing minor renovation"
  | "Housing moving assistance"
  | "Housing eligibility determination"
  | "Security deposits"
  | "One-time for eviction prevention";

export interface PathInformation {
  typeOfPathFundedService?: PathFundedServiceType;
}

export interface PathFieldRule {
  key: 'typeOfPathFundedService';
  label: string;
  control: 'select';
  visible: boolean;
  required: boolean;
  transport: 'rest';
  options: PathFundedServiceType[];
}

export interface PathServiceRules {
  verifiedOn: string;
  serviceTypes: PathFundedServiceType[];
  fields: PathFieldRule[];
}

/** Verified static HUD 4.14 PATH Funded Services contract (zero runtime lookups). */
export function getPathServiceRules(selection?: { typeOfPathFundedService?: PathFundedServiceType }): PathServiceRules;
