import { Actor, log, ProxyConfiguration } from 'apify';
import * as cheerio from 'cheerio';
import type {
    ActorInput,
    KeywordResult,
    SerpEntry,
    FeaturedSnippet,
    LocalPackEntry,
    AdditionalPosition,
} from './types.js';

await Actor.init();

// ---------------------------------------------------------------------------
// Input parsing & validation
// ---------------------------------------------------------------------------

const rawInput = await Actor.getInput<Partial<ActorInput>>() ?? {};

// Validate and normalise keywords
let rawKeywords = rawInput.keywords ?? ['apify web scraper'];
if (!Array.isArray(rawKeywords) || rawKeywords.length === 0) {
    rawKeywords = ['apify web scraper'];
}

// Truncate keywords longer than 200 chars and warn
const keywords: string[] = rawKeywords.slice(0, 1000).map((kw, idx) => {
    if (typeof kw !== 'string') return String(kw);
    if (kw.length > 200) {
        log.warning(`Keyword at index ${idx} exceeds 200 characters — truncating to 200.`);
        return kw.substring(0, 200);
    }
    return kw;
}).filter(kw => kw.trim().length > 0);

if (keywords.length === 0) {
    log.error('No valid keywords provided.');
    await Actor.exit({ exitCode: 1 });
}

const input: ActorInput = {
    keywords,
    domain: (rawInput.domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
    maxPosition: Math.min(Math.max(rawInput.maxPosition ?? 100, 1), 100),
    country: (rawInput.country ?? 'us').toLowerCase(),
    language: rawInput.language ?? 'en',
    location: rawInput.location ?? '',
    device: rawInput.device === 'mobile' ? 'mobile' : 'desktop',
    includeSerp: rawInput.includeSerp ?? false,
    includeFeaturedSnippet: rawInput.includeFeaturedSnippet ?? true,
    includePeopleAlsoAsk: rawInput.includePeopleAlsoAsk ?? true,
    includeLocalPack: rawInput.includeLocalPack ?? false,
    includeAds: rawInput.includeAds ?? false,
    proxyConfiguration: rawInput.proxyConfiguration ?? { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
};

log.info('Google Position Checker starting', {
    keywords: `${keywords.length} keyword(s)`,
    domain: input.domain || '(all — no domain filter)',
    maxPosition: input.maxPosition,
    country: input.country,
    language: input.language,
    device: input.device,
});

// ---------------------------------------------------------------------------
// Proxy setup
// ---------------------------------------------------------------------------

let proxyConfig: ProxyConfiguration | null = null;
try {
    if (input.proxyConfiguration.useApifyProxy !== false) {
        proxyConfig = await Actor.createProxyConfiguration({
            groups: input.proxyConfiguration.apifyProxyGroups ?? ['RESIDENTIAL'],
        }) ?? null;
    } else if (input.proxyConfiguration.proxyUrls && input.proxyConfiguration.proxyUrls.length > 0) {
        proxyConfig = await Actor.createProxyConfiguration({
            proxyUrls: input.proxyConfiguration.proxyUrls,
        }) ?? null;
    }
} catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warning(`Proxy configuration failed: ${msg}. Continuing without proxy (may be blocked).`);
}

// ---------------------------------------------------------------------------
// User-Agent pool
// ---------------------------------------------------------------------------

const DESKTOP_USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
];

const MOBILE_USER_AGENTS = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.6167.144 Mobile Safari/537.36',
    'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.6167.144 Mobile Safari/537.36',
];

function randomUA(): string {
    const pool = input.device === 'mobile' ? MOBILE_USER_AGENTS : DESKTOP_USER_AGENTS;
    return pool[Math.floor(Math.random() * pool.length)];
}

// ---------------------------------------------------------------------------
// URL builder
// ---------------------------------------------------------------------------

/**
 * Encode location string as Google's `uule` parameter.
 * Uses the canonical encoded location format Google accepts.
 */
function encodeUule(location: string): string {
    const encoded = Buffer.from(`w+CAIQICI${Buffer.from(location).toString('base64')}`).toString('base64');
    return encoded;
}

function buildSearchUrl(keyword: string): string {
    const params = new URLSearchParams();
    params.set('q', keyword);
    params.set('num', String(Math.min(input.maxPosition, 100)));
    params.set('gl', input.country);
    params.set('hl', input.language);
    // Google's pws=0 disables personalised search
    params.set('pws', '0');
    // nfpr=1 disables spelling correction redirects
    params.set('nfpr', '1');
    // Source identifier
    params.set('source', 'lnms');

    if (input.device === 'mobile') {
        params.set('ie', 'UTF-8');
    }

    if (input.location.trim()) {
        params.set('uule', encodeUule(input.location.trim()));
    }

    return `https://www.google.com/search?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// HTML parsers
// ---------------------------------------------------------------------------

function extractDomain(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return '';
    }
}

/**
 * Check whether a URL/domain matches the target domain.
 * Matches exact domain, www prefix, and subdomains.
 */
function matchesDomain(url: string, target: string): boolean {
    if (!target) return false;
    const urlDomain = extractDomain(url);
    if (!urlDomain) return false;
    // Exact match or subdomain match
    return urlDomain === target ||
        urlDomain.endsWith(`.${target}`) ||
        target.endsWith(`.${urlDomain}`);
}

function parseSerpPage(html: string, keyword: string): ParsedSerp {
    const $ = cheerio.load(html);
    const serpEntries: SerpEntry[] = [];
    const paaQuestions: string[] = [];
    const localPackEntries: LocalPackEntry[] = [];
    let featuredSnippet: FeaturedSnippet | null = null;
    let totalResults: string | null = null;
    let knowledgePanel = false;
    let adCount = 0;

    // Check for CAPTCHA / block signals
    const pageText = $.text().toLowerCase();
    if (
        pageText.includes('our systems have detected unusual traffic') ||
        pageText.includes('please solve this captcha') ||
        ($('form[action*="captcha"]').length > 0) ||
        ($('#recaptcha').length > 0)
    ) {
        return { serpEntries, featuredSnippet, paaQuestions, localPackEntries, totalResults, knowledgePanel, blocked: true, adCount };
    }

    // Total results count
    const resultStatsEl = $('#result-stats, #resultStats');
    if (resultStatsEl.length > 0) {
        const statsText = resultStatsEl.text();
        const match = statsText.match(/[\d,]+/);
        if (match) totalResults = match[0];
    }

    // Knowledge Panel detection
    if ($('[data-attrid="kc:/collection/knowledge_panels/has_known_entities"]').length > 0 ||
        $('div[data-md="89"]').length > 0 ||
        $('div[data-attrid="title"]').length > 0) {
        knowledgePanel = true;
    }

    // People Also Ask extraction
    if (input.includePeopleAlsoAsk) {
        $('[data-sgrd="true"] [role="heading"]').each((_, el) => {
            const q = $(el).text().trim();
            if (q && q.endsWith('?')) paaQuestions.push(q);
        });
        // Alternate PAA selector
        $('div.related-question-pair span').each((_, el) => {
            const q = $(el).text().trim();
            if (q && q.endsWith('?') && !paaQuestions.includes(q)) paaQuestions.push(q);
        });
        // More generic PAA fallback
        $('[jsname="yEVEwb"] [aria-expanded]').each((_, el) => {
            const q = $(el).text().trim();
            if (q && q.length > 5 && !paaQuestions.includes(q)) paaQuestions.push(q);
        });
    }

    // Local pack detection
    if (input.includeLocalPack) {
        $('div[data-ved] .rllt__details, div[data-qid] .rllt__details').each((_, el) => {
            const name = $(el).find('[role="heading"], .dbg0pd, h3').first().text().trim();
            const address = $(el).find('.rllt__details div').eq(1).text().trim() || null;
            const rating = $(el).find('[aria-label*="stars"], [aria-label*="star"]').first().attr('aria-label') ?? null;
            const reviewCount = $(el).find('[aria-label*="reviews"]').first().text().trim() || null;
            if (name) {
                localPackEntries.push({ name, address: address || null, rating, reviewCount: reviewCount || null });
            }
        });
    }

    // -----------------------------------------------------------------------
    // Main organic results parsing
    // Google changes selectors frequently; try multiple patterns
    // -----------------------------------------------------------------------
    let organicPosition = 0;

    // Primary selector: div[data-sokoban-container] or h3 parent pattern
    const resultSelectors = [
        'div.g:not([data-hveid]) div[data-sokoban-container]',
        'div.g div.yuRUbf',
        'div.g h3',
    ];

    // Build a set of result blocks to iterate
    // We use the most stable pattern: look for <h3> within result divs
    const seenUrls = new Set<string>();

    // Try to collect result blocks via the most common selectors
    // Each "result" block contains title, URL, snippet
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allResultBlocks: cheerio.Cheerio<any>[] = [];

    // Google wraps results in div.g — collect all
    $('div.g').each((_, el) => {
        allResultBlocks.push($(el));
    });

    // Also check tF2Cxc (newer Google layout)
    $('div.tF2Cxc').each((_, el) => {
        allResultBlocks.push($(el));
    });

    // Deduplicate blocks by their first link href
    const processedBlocks = new Set<string>();

    for (const block of allResultBlocks) {
        const linkEl = block.find('a[href]').first();
        const href = linkEl.attr('href') ?? '';

        // Skip if no valid http URL
        if (!href.startsWith('http') && !href.startsWith('/url?')) continue;

        // Resolve /url?q= redirects
        let url = href;
        if (href.startsWith('/url?')) {
            try {
                const urlParams = new URL('https://www.google.com' + href).searchParams;
                url = urlParams.get('q') ?? href;
            } catch {
                url = href;
            }
        }

        // Skip internal Google URLs
        if (url.includes('google.com/search') || url.includes('accounts.google.com')) continue;
        if (!url.startsWith('http')) continue;

        // Dedup
        if (processedBlocks.has(url)) continue;
        processedBlocks.add(url);

        const titleEl = block.find('h3').first();
        const title = titleEl.text().trim();
        if (!title) continue;

        // Snippet — try multiple selectors
        let snippet: string | null = null;
        const snippetEl = block.find('[data-sncf="1"], .VwiC3b, .yXK7lf, .s3v9rd, div.IsZvec, .lEBKkf').first();
        if (snippetEl.length) {
            snippet = snippetEl.text().trim() || null;
        }

        // Display URL
        let displayUrl: string | null = null;
        const displayUrlEl = block.find('cite, .iUh30, .tjvcx').first();
        if (displayUrlEl.length) {
            displayUrl = displayUrlEl.text().trim() || null;
        }

        // Check if this is an ad
        const isAd = block.find('[aria-label*="Ad"], [data-text-ad]').length > 0 ||
            block.closest('[aria-label*="Ad"]').length > 0 ||
            block.find('span:contains("Sponsored")').length > 0 ||
            block.find('.x2VHCd').length > 0;

        if (isAd) {
            adCount++;
            if (!input.includeAds) {
                seenUrls.add(url);
                continue;
            }
        }

        organicPosition++;

        const domainStr = extractDomain(url);
        const isFeaturedSnippet = organicPosition === 1 &&
            (block.find('[data-featured-snippet]').length > 0 ||
             block.closest('[data-featured-snippet]').length > 0 ||
             block.find('.osrp-blk').length > 0 ||
             block.find('.xpdopen').length > 0);

        const entry: SerpEntry = {
            position: organicPosition,
            url,
            title,
            domain: domainStr,
            snippet: snippet || null,
            displayUrl: displayUrl || null,
            isAd,
            isFeaturedSnippet,
        };

        serpEntries.push(entry);
        seenUrls.add(url);

        // Extract featured snippet info
        if (input.includeFeaturedSnippet && isFeaturedSnippet && featuredSnippet === null) {
            featuredSnippet = {
                isOwner: matchesDomain(url, input.domain),
                ownerDomain: domainStr || null,
                ownerUrl: url,
                content: snippet,
            };
        }
    }

    // If we got zero results from div.g, try a looser approach with h3 + nearby links
    if (serpEntries.length === 0) {
        $('h3').each((_, el) => {
            const h3 = $(el);
            const title = h3.text().trim();
            if (!title) return;

            const linkEl = h3.closest('a').length ? h3.closest('a') : h3.parent().find('a').first();
            let url = linkEl.attr('href') ?? '';

            if (url.startsWith('/url?')) {
                try {
                    const urlParams = new URL('https://www.google.com' + url).searchParams;
                    url = urlParams.get('q') ?? url;
                } catch { /* ignore */ }
            }

            if (!url.startsWith('http')) return;
            if (url.includes('google.com/search') || url.includes('google.com/images')) return;
            if (seenUrls.has(url)) return;

            seenUrls.add(url);
            organicPosition++;

            serpEntries.push({
                position: organicPosition,
                url,
                title,
                domain: extractDomain(url),
                snippet: null,
                displayUrl: null,
                isAd: false,
                isFeaturedSnippet: false,
            });
        });
    }

    return {
        serpEntries,
        featuredSnippet,
        paaQuestions,
        localPackEntries,
        totalResults,
        knowledgePanel,
        blocked: false,
        adCount,
    };
}

interface ParsedSerp {
    serpEntries: SerpEntry[];
    featuredSnippet: FeaturedSnippet | null;
    paaQuestions: string[];
    localPackEntries: LocalPackEntry[];
    totalResults: string | null;
    knowledgePanel: boolean;
    blocked: boolean;
    adCount: number;
}

// ---------------------------------------------------------------------------
// HTTP fetch with proxy and retry logic
// ---------------------------------------------------------------------------

async function fetchWithRetry(url: string, retries = 3): Promise<{ html: string; blocked: boolean }> {
    const delays = [10_000, 30_000, 60_000];

    for (let attempt = 0; attempt < retries; attempt++) {
        const ua = randomUA();

        const headers: Record<string, string> = {
            'User-Agent': ua,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language': `${input.language}-${input.country.toUpperCase()},${input.language};q=0.9,en;q=0.8`,
            'Accept-Encoding': 'gzip, deflate, br',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'none',
            'Upgrade-Insecure-Requests': '1',
            'Cache-Control': 'max-age=0',
        };

        if (input.device === 'mobile') {
            headers['Sec-CH-UA-Mobile'] = '?1';
        }

        try {
            let proxyUrl: string | undefined;
            if (proxyConfig) {
                proxyUrl = await proxyConfig.newUrl();
            }

            const fetchOptions: RequestInit = {
                method: 'GET',
                headers,
                signal: AbortSignal.timeout(30_000),
                redirect: 'follow',
            };

            let response: Response;
            if (proxyUrl) {
                // Use got-scraping or native fetch with proxy via env var isn't reliable;
                // we rely on Apify proxy routing being set at the network level when using
                // ProxyConfiguration.newUrl() with session assignment.
                // For HTTP proxies we set the env variable approach via node's http_proxy.
                // In Apify actors, the recommended approach is to use GotScraping or
                // CheerioCrawler. Since we're doing direct fetch for simplicity here,
                // we route through the proxy URL if it's set.
                process.env.https_proxy = proxyUrl;
                process.env.http_proxy = proxyUrl;
                response = await fetch(url, fetchOptions);
                delete process.env.https_proxy;
                delete process.env.http_proxy;
            } else {
                response = await fetch(url, fetchOptions);
            }

            if (response.status === 429 || response.status === 503) {
                log.warning(`Rate limited (${response.status}) on attempt ${attempt + 1}/${retries} — backing off ${delays[attempt] / 1000}s`);
                if (attempt < retries - 1) {
                    await sleep(delays[attempt]);
                }
                continue;
            }

            if (!response.ok) {
                log.warning(`HTTP ${response.status} for ${url} on attempt ${attempt + 1}`);
                if (attempt < retries - 1) {
                    await sleep(5_000 + Math.random() * 5_000);
                }
                continue;
            }

            const html = await response.text();

            // Check for CAPTCHA / block signals in response
            if (
                html.includes('Our systems have detected unusual traffic') ||
                html.includes('please solve this captcha') ||
                (html.includes('recaptcha') && html.includes('g-recaptcha'))
            ) {
                log.warning(`Google blocked/CAPTCHA on attempt ${attempt + 1}/${retries} — backing off ${delays[attempt] / 1000}s`);
                if (attempt < retries - 1) {
                    await sleep(delays[attempt]);
                }
                continue;
            }

            return { html, blocked: false };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (proxyConfig) {
                // Clean up proxy env vars on error
                delete process.env.https_proxy;
                delete process.env.http_proxy;
            }
            log.warning(`Fetch error on attempt ${attempt + 1}/${retries}: ${msg}`);
            if (attempt < retries - 1) {
                await sleep(5_000 + Math.random() * 3_000);
            }
        }
    }

    return { html: '', blocked: true };
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Per-keyword processing
// ---------------------------------------------------------------------------

async function checkKeyword(keyword: string): Promise<KeywordResult> {
    const url = buildSearchUrl(keyword);
    const checkedAt = new Date().toISOString();

    log.info(`Checking keyword: "${keyword}" → ${url}`);

    const { html, blocked } = await fetchWithRetry(url, 3);

    if (blocked || !html) {
        log.warning(`Keyword "${keyword}" blocked by Google after all retries.`);
        return {
            keyword,
            domain: input.domain,
            position: null,
            page: null,
            url: null,
            title: null,
            snippet: null,
            displayUrl: null,
            additionalPositions: [],
            country: input.country,
            language: input.language,
            location: input.location,
            device: input.device,
            featuredSnippet: null,
            peopleAlsoAsk: [],
            localPack: null,
            knowledgePanel: false,
            totalResults: null,
            serp: [],
            error: 'Blocked by Google after maximum retries.',
            errorCode: 'BLOCKED_BY_GOOGLE',
            checkedAt,
        };
    }

    const parsed = parseSerpPage(html, keyword);

    if (parsed.blocked) {
        log.warning(`CAPTCHA/block detected in HTML for keyword "${keyword}".`);
        return {
            keyword,
            domain: input.domain,
            position: null,
            page: null,
            url: null,
            title: null,
            snippet: null,
            displayUrl: null,
            additionalPositions: [],
            country: input.country,
            language: input.language,
            location: input.location,
            device: input.device,
            featuredSnippet: null,
            peopleAlsoAsk: [],
            localPack: null,
            knowledgePanel: false,
            totalResults: null,
            serp: [],
            error: 'CAPTCHA challenge detected.',
            errorCode: 'CAPTCHA_DETECTED',
            checkedAt,
        };
    }

    if (parsed.serpEntries.length === 0) {
        log.warning(`No SERP results parsed for keyword "${keyword}" — possible parse error or empty results.`);
    }

    // Find target domain position
    let primaryPosition: number | null = null;
    let primaryEntry: SerpEntry | null = null;
    const additionalPositions: AdditionalPosition[] = [];

    if (input.domain) {
        for (const entry of parsed.serpEntries) {
            if (matchesDomain(entry.url, input.domain)) {
                if (primaryPosition === null) {
                    primaryPosition = entry.position;
                    primaryEntry = entry;
                } else {
                    // Additional occurrences of the same domain
                    additionalPositions.push({
                        position: entry.position,
                        url: entry.url,
                        title: entry.title,
                    });
                }
            }
        }

        // Check featured snippet ownership → position 0
        if (parsed.featuredSnippet?.isOwner && primaryPosition === null) {
            primaryPosition = 0;
            log.info(`Keyword "${keyword}": ${input.domain} owns the featured snippet (position 0)`);
        }
    } else {
        // No domain filter — just return position 1
        if (parsed.serpEntries.length > 0) {
            primaryPosition = 1;
            primaryEntry = parsed.serpEntries[0];
        }
    }

    const result: KeywordResult = {
        keyword,
        domain: input.domain,
        position: primaryPosition,
        page: primaryPosition !== null ? Math.ceil(primaryPosition / 10) : null,
        url: primaryEntry?.url ?? null,
        title: primaryEntry?.title ?? null,
        snippet: primaryEntry?.snippet ?? null,
        displayUrl: primaryEntry?.displayUrl ?? null,
        additionalPositions,
        country: input.country,
        language: input.language,
        location: input.location,
        device: input.device,
        featuredSnippet: input.includeFeaturedSnippet ? (parsed.featuredSnippet ?? null) : null,
        peopleAlsoAsk: input.includePeopleAlsoAsk ? parsed.paaQuestions : [],
        localPack: (input.includeLocalPack && parsed.localPackEntries.length > 0) ? parsed.localPackEntries : null,
        knowledgePanel: parsed.knowledgePanel,
        totalResults: parsed.totalResults,
        serp: input.includeSerp ? parsed.serpEntries : [],
        error: null,
        errorCode: null,
        checkedAt,
    };

    return result;
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

log.info(`Processing ${keywords.length} keyword(s)...`);

let checked = 0;
let failed = 0;

for (let i = 0; i < keywords.length; i++) {
    const keyword = keywords[i];

    const result = await checkKeyword(keyword);

    await Actor.pushData(result);

    if (result.errorCode) {
        failed++;
        log.warning(`Keyword "${keyword}" failed: ${result.errorCode}`);
    } else {
        // Only charge PPE for successful checks
        try {
            await Actor.charge({ eventName: 'keyword-checked', count: 1 });
        } catch (chargeErr) {
            const msg = chargeErr instanceof Error ? chargeErr.message : String(chargeErr);
            log.debug(`Charge skipped (PPE not configured or free tier): ${msg}`);
        }
        checked++;

        const posInfo = result.position !== null
            ? `position ${result.position}`
            : 'not found in top results';
        log.info(`Keyword "${keyword}": ${posInfo}`);
    }

    // Rate limiting: wait between searches (5–10s randomised)
    if (i < keywords.length - 1) {
        const delay = 5_000 + Math.random() * 5_000;
        log.debug(`Waiting ${Math.round(delay / 1000)}s before next keyword...`);
        await sleep(delay);
    }
}

log.info(`Google Position Checker finished. Checked: ${checked}, Failed: ${failed}`);

// Save a summary to key-value store
const summary = {
    totalKeywords: keywords.length,
    checked,
    failed,
    domain: input.domain || null,
    country: input.country,
    device: input.device,
    completedAt: new Date().toISOString(),
};

await Actor.setValue('OUTPUT', JSON.stringify(summary), { contentType: 'application/json; charset=utf-8' });

await Actor.exit();
