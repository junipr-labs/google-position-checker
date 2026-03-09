export interface ActorInput {
    keywords: string[];
    domain: string;
    maxPosition: number;
    country: string;
    language: string;
    location: string;
    device: 'desktop' | 'mobile';
    includeSerp: boolean;
    includeFeaturedSnippet: boolean;
    includePeopleAlsoAsk: boolean;
    includeLocalPack: boolean;
    includeAds: boolean;
    proxyConfiguration: ProxyConfig;
}

export interface ProxyConfig {
    useApifyProxy?: boolean;
    apifyProxyGroups?: string[];
    proxyUrls?: string[];
}

export interface SerpEntry {
    position: number;
    url: string;
    title: string;
    domain: string;
    snippet: string | null;
    displayUrl: string | null;
    isAd: boolean;
    isFeaturedSnippet: boolean;
}

export interface FeaturedSnippet {
    isOwner: boolean;
    ownerDomain: string | null;
    ownerUrl: string | null;
    content: string | null;
}

export interface LocalPackEntry {
    name: string;
    address: string | null;
    rating: string | null;
    reviewCount: string | null;
}

export interface KeywordResult {
    keyword: string;
    domain: string;
    position: number | null;
    page: number | null;
    url: string | null;
    title: string | null;
    snippet: string | null;
    displayUrl: string | null;
    additionalPositions: AdditionalPosition[];
    country: string;
    language: string;
    location: string;
    device: string;
    featuredSnippet: FeaturedSnippet | null;
    peopleAlsoAsk: string[];
    localPack: LocalPackEntry[] | null;
    knowledgePanel: boolean;
    totalResults: string | null;
    serp: SerpEntry[];
    error: string | null;
    errorCode: string | null;
    checkedAt: string;
}

export interface AdditionalPosition {
    position: number;
    url: string;
    title: string;
}
