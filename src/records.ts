/**
 * The records kept on the device, as the EmartCRM API sends them (openapi.json in EmartCRM-Core). Each app checks in its
 * tests that these are the same as the types it generates from the API.
 */

export type DealStage = 'first_contact' | 'visit' | 'negotiation' | 'agreement' | 'closed' | 'lost';
export type DealType = 'sale' | 'rent' | 'presale' | 'partnership';
export type PropertyType = 'apartment' | 'villa' | 'house' | 'teardown' | 'land' | 'office' | 'shop' | 'other';
export type FollowUpType = 'call' | 'visit' | 'message' | 'task';
export type ListingSource = 'own' | 'colleague';
export type ListingStatus = 'active' | 'closed' | 'archived';
export type ClientSource =
  'walk_in' | 'phone' | 'referral' | 'divar' | 'sheypoor' | 'website' | 'social_media' | 'colleague' | 'other' | 'office_sign';

/** What came out of a visit. */
export type VisitOutcome = 'liked' | 'too_expensive' | 'too_dark' | 'too_small' | 'wrong_area' | 'wants_other' | 'no_show';
export type PartnershipKind = 'build' | 'renovate';
export type BuilderJob = 'buy_land' | 'partner_to_build' | 'partner_to_renovate' | 'buy_to_renovate';

/** What matters to builders in a listing. */
export interface BuildingFacts {
  partnership: PartnershipKind | null;
  ownerSharePercent?: number | null;
  cashToOwner?: number | null;
  frontage?: number | null;
  streetWidth?: number | null;
  needsRenovation: boolean;
}

/** What a builder looks for. */
export interface BuilderWishes {
  jobs: BuilderJob[];
  frontageMin?: number | null;
  streetWidthMin?: number | null;
  ownerShareMax?: number | null;
}

/** The last change of a listing's price. */
export interface PriceChange {
  at: string;
  oldPrice?: number | null;
  oldDeposit?: number | null;
  oldMonthlyRent?: number | null;
  newPrice?: number | null;
  newDeposit?: number | null;
  newMonthlyRent?: number | null;
  percent: number;
}

export interface Ref {
  id: string;
  name: string;
}

export interface Client {
  id: string;
  name: string;
  phone: string;
  secondaryPhone?: string | null;
  type: string;
  source: ClientSource;
  assignedAgent: Ref;
  note?: string | null;
  isArchived: boolean;
  stage: DealStage | null;
  lastFollowUpAt?: string | null;
  createdAt: string;
  needsSummary?: string | null;
}

export interface Needs {
  clientId: string;
  dealType: DealType;
  propertyTypes: PropertyType[];
  budgetMin?: number | null;
  budgetMax?: number | null;
  monthlyRentMax?: number | null;
  areas: string[];
  sizeMin?: number | null;
  sizeMax?: number | null;
  roomsMin?: number | null;
  floorMax?: number | null;
  /** Listings without one of these are not suggested. */
  mustHaves: string[];
  /** Good to have: they only put suggestions in order. */
  niceToHaves: string[];
  note?: string | null;
  updatedAt?: string | null;
  /** Which of budget, area and size are not known yet. */
  missing: string[];
  builder: BuilderWishes | null;
}

export interface Deal {
  id: string;
  client: { id: string; name: string; phone: string; needsSummary?: string | null };
  subjectId?: string | null;
  title: string;
  stage: DealStage;
  amount?: number | null;
  agent: Ref;
  stageChangedAt: string;
  closedAt?: string | null;
  lostReason?: string | null;
  createdAt: string;
}

export interface FollowUp {
  id: string;
  client: { id: string; name: string; phone: string };
  dealId?: string | null;
  type: FollowUpType;
  title: string;
  note?: string | null;
  dueAt: string;
  doneAt?: string | null;
  result?: string | null;
  isOverdue: boolean;
  agent: Ref;
  createdAt: string;
  /** The listing it is about. */
  subjectId?: string | null;
  outcome: VisitOutcome | null;
}

export interface Photo {
  id: string;
  url: string;
  thumbUrl: string;
  kind: 'photo' | 'panorama';
  width?: number | null;
  height?: number | null;
  /** A real 360 photo; a panorama without it is a strip from a phone. */
  is360: boolean;
  roomName?: string | null;
  /** Doors in a panorama that lead to other panoramas of the listing. */
  links: { photoId: string; x: number; y: number }[];
}

export interface Listing {
  id: string;
  number: number;
  title: string;
  dealType: DealType;
  propertyType: PropertyType;
  price?: number | null;
  deposit?: number | null;
  monthlyRent?: number | null;
  size: number;
  rooms: number;
  floor?: number | null;
  totalFloors?: number | null;
  ageYears?: number | null;
  area: string;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  features: string[];
  description?: string | null;
  ownerName?: string | null;
  ownerPhone?: string | null;
  source: ListingSource;
  colleagueAgency: Ref | null;
  commissionSplitPercent?: number | null;
  agent: Ref;
  status: ListingStatus;
  photos: Photo[];
  hasPanorama: boolean;
  createdAt: string;
  updatedAt?: string | null;
  matchCount: number;
  ownerHidden: boolean;
  hiddenFromPage: boolean;
  lastPriceChange: PriceChange | null;
  building: BuildingFacts | null;
  /** Set while its ad is out on Divar, as the agent said. */
  divarAd: DivarAd | null;
}

export interface DivarAd {
  since: string;
  url?: string | null;
}

export interface Colleague {
  id: string;
  name: string;
  contactName?: string | null;
  phone?: string | null;
  areas: string[];
  defaultSplitPercent?: number | null;
  lastContactAt?: string | null;
  note?: string | null;
  activeListings: number;
  createdAt: string;
}

export interface Paged<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface Problem {
  status: number;
  title: string;
  detail: string;
  code: string;
  errors?: Record<string, string[]>;
}
