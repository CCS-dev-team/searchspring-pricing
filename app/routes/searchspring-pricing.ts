import type { LoaderFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";

const API_VERSION = process.env.SHOPIFY_API_VERSION ?? "2025-10";
const GROUP_NAMESPACE = "custom";
const GROUP_KEY = "searchspring";

const LOCATION_CACHE_MS = 10 * 60 * 1000;
const PRICE_CACHE_MS = 5 * 60 * 1000;

type PriceEntry = { price: number; compare_at_price?: number };
type CacheEntry<T> = { value: T; expires: number };

const locationCache = new Map<string, CacheEntry<string[]>>();
const priceCache = new Map<string, CacheEntry<Record<string, PriceEntry>>>();

let tokenCache: { token: string; expires: number } | null = null;

// ---------------------------------------------------------------- helpers

function ok(data: unknown) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}

function toGid(type: string, id: string) {
  return id.startsWith("gid://") ? id : `gid://shopify/${type}/${id}`;
}

function bareId(value?: string | null) {
  if (!value) return null;
  const parts = value.split("/");
  return parts[parts.length - 1] || null;
}

function cacheGet<T>(map: Map<string, CacheEntry<T>>, key: string): T | null {
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet<T>(map: Map<string, CacheEntry<T>>, key: string, value: T, ttl: number) {
  map.set(key, { value, expires: Date.now() + ttl });
}

// ------------------------------------------------------- admin API client

async function clientCredentialsToken(shop: string): Promise<string | null> {
  const clientId = process.env.SHOPIFY_API_KEY;
  const clientSecret = process.env.SHOPIFY_API_SECRET;
  if (!clientId || !clientSecret) return null;

  if (tokenCache && tokenCache.expires > Date.now() + 60_000) return tokenCache.token;

  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  if (!res.ok) {
    console.error(
      "[ss-pricing] client credentials failed",
      res.status,
      (await res.text()).slice(0, 400),
    );
    return null;
  }

  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) return null;

  tokenCache = {
    token: body.access_token,
    expires: Date.now() + (body.expires_in ?? 86399) * 1000,
  };
  return tokenCache.token;
}

type GraphQLRunner = (query: string, variables: Record<string, unknown>) => Promise<any>;

async function getGraphQLRunner(shop: string): Promise<GraphQLRunner | null> {
  // 1. Preferred: stored offline session (normal app install path)
  try {
    const { admin } = await unauthenticated.admin(shop);
    return async (query, variables) => {
      const res = await admin.graphql(query, { variables });
      return res.json();
    };
  } catch (error) {
    console.error(
      "[ss-pricing] offline session unavailable, trying client credentials:",
      error instanceof Error ? error.message : String(error),
    );
  }

  // 2. Fallback: client credentials token (survives ephemeral session loss)
  const token = await clientCredentialsToken(shop);
  if (!token) return null;

  return async (query, variables) => {
    const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      console.error("[ss-pricing] graphql http error", res.status, (await res.text()).slice(0, 400));
      return null;
    }
    return res.json();
  };
}

// ------------------------------------------------------------ group lookup

const LOCATIONS_BY_GROUP_QUERY = `#graphql
  query CompaniesWithLocations($after: String) {
    companies(first: 50, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        name
        locations(first: 100) {
          nodes {
            id
            name
            metafield(namespace: "custom", key: "searchspring") {
              value
            }
          }
        }
      }
    }
  }
`;

function resolveGroupFromEnv(group: string): string | null {
  const raw = process.env.COMPANY_LOCATION_MAP;
  if (!raw) return null;
  try {
    const map = JSON.parse(raw) as Record<string, string>;
    const wanted = group.trim().toUpperCase();
    for (const [key, value] of Object.entries(map)) {
      if (key.trim().toUpperCase() === wanted) return value;
    }
  } catch {
    console.error("[ss-pricing] COMPANY_LOCATION_MAP is not valid JSON");
  }
  return null;
}


async function resolveGroupToLocations(
  run: GraphQLRunner,
  group: string,
): Promise<string[]> {
  const wanted = group.trim().toLowerCase();
  const cached = cacheGet(locationCache, wanted);
  if (cached) return cached;

  const matches: string[] = [];
  let after: string | null = null;
  let guard = 0;

  do {
    const data = await run(LOCATIONS_BY_GROUP_QUERY, { after });
    const companies = data?.data?.companies;
    if (!companies) break;

    for (const company of companies.nodes ?? []) {
      for (const location of company?.locations?.nodes ?? []) {
        const raw = String(location?.metafield?.value ?? "").trim().toLowerCase();
        if (!raw) continue;
        // Supports "GLADS", "glads,ll5", "GLADS | LL5"
        const tokens = raw.split(/[,|;]/).map((t) => t.trim());
        if (tokens.includes(wanted)) matches.push(location.id);
      }
    }

    after = companies.pageInfo?.hasNextPage ? companies.pageInfo.endCursor : null;
    guard += 1;
  } while (after && guard < 40);

  if (matches.length) cacheSet(locationCache, wanted, matches, LOCATION_CACHE_MS);
  return matches;
}


// ------------------------------------------------------------ price lookup

const PRICES_QUERY = `#graphql
  query VariantContextualPrices($ids: [ID!]!, $companyLocationId: ID!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        contextualPricing(context: { companyLocationId: $companyLocationId }) {
          price {
            amount
          }
          compareAtPrice {
            amount
          }
        }
      }
    }
  }
`;

async function fetchPrices(
  run: GraphQLRunner,
  variantIds: string[],
  locationGid: string,
): Promise<Record<string, PriceEntry>> {
  const cacheKey = `${locationGid}::${[...variantIds].sort().join(",")}`;
  const cached = cacheGet(priceCache, cacheKey);
  if (cached) return cached;

  const data = await run(PRICES_QUERY, {
    ids: variantIds.map((id) => toGid("ProductVariant", id)),
    companyLocationId: locationGid,
  });

  const nodes = data?.data?.nodes ?? [];
  const out: Record<string, PriceEntry> = {};

  variantIds.forEach((sourceId, index) => {
    const pricing = nodes[index]?.contextualPricing;
    const amount = pricing?.price?.amount;
    const compareAt = pricing?.compareAtPrice?.amount;
    if (amount == null) return;
    out[sourceId] = {
      price: Number(amount),
      ...(compareAt != null ? { compare_at_price: Number(compareAt) } : {}),
    };
  });

  cacheSet(priceCache, cacheKey, out, PRICE_CACHE_MS);
  return out;
}

// ------------------------------------------------------------------ loader

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const debug = url.searchParams.get("debug") === "1";

  try {
    await authenticate.public.appProxy(request);
  } catch (error) {
    console.error(
      "[ss-pricing] proxy signature check failed:",
      error instanceof Error ? error.message : String(error),
    );
    return ok({});
  }

  const shop = url.searchParams.get("shop") ?? "";
  const rawIds = url.searchParams.get("ids") ?? "";
  const group = url.searchParams.get("group");
  const locationIdParam =
    url.searchParams.get("company_location_id") ?? url.searchParams.get("companyLocationId");
  const customerId = url.searchParams.get("logged_in_customer_id");

  if (!shop || !rawIds) return ok({});

  const variantIds = rawIds
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!variantIds.length) return ok({});

  const run = await getGraphQLRunner(shop);
  if (!run) {
    console.error("[ss-pricing] no admin client available for", shop);
    return ok(debug ? { ok: false, error: "no_admin_client", shop } : {});
  }

  // Resolve which company location to price against.
   let locationGid: string | null = null;

  if (locationIdParam) {
    locationGid = toGid("CompanyLocation", locationIdParam);
  } else if (group) {
    const mapped = resolveGroupFromEnv(group);
    if (mapped) {
      locationGid = toGid("CompanyLocation", mapped);
    } else {
      const matches = await resolveGroupToLocations(run, group);
      if (matches.length) {
        locationGid = matches[0];
        if (matches.length > 1) {
          console.warn(
            `[ss-pricing] group "${group}" matched ${matches.length} locations, using ${matches[0]}`,
          );
        }
      }
    }
  }


  if (!locationGid) {
    console.warn(
      `[ss-pricing] could not resolve pricing context. group=${group} company_location_id=${locationIdParam} customer=${customerId}`,
    );
    return ok(
      debug
        ? { ok: false, error: "unresolved_context", group, locationIdParam, customerId, shop }
        : {},
    );
  }

  try {
    const prices = await fetchPrices(run, variantIds, locationGid);

    if (debug) {
      const resolvedLocationGids = group ? await resolveGroupToLocations(run, group) : [];
      return ok({
        ok: true,
        mode: "debug",
        shop,
        group,
        companyLocationId: locationGid,
        resolvedLocationGids,
        requestedIds: variantIds,
        prices,
      });
    }

    return ok(prices);
  } catch (error) {
    console.error(
      "[ss-pricing] price fetch failed:",
      error instanceof Error ? error.message : String(error),
    );
    return ok(debug ? { ok: false, error: "price_fetch_failed" } : {});
  }
};

