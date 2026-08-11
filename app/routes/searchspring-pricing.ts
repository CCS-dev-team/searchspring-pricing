import type { LoaderFunctionArgs } from "react-router";
import { authenticate, unauthenticated } from "../shopify.server";

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}

function numericToGid(type: string, id: string) {
  return `gid://shopify/${type}/${id}`;
}

function gidToNumericId(gid: string | null | undefined) {
  if (!gid) return null;

  const parts = gid.split("/");
  return parts[parts.length - 1] || null;
}

function normaliseGroup(value: string | null | undefined) {
  return value?.trim().toLowerCase() || null;
}

type CompanyLocationAssignment = {
  companyLocation?: {
    id?: string | null;
    name?: string | null;
    metafield?: {
      value?: string | null;
    } | null;
  } | null;
  role?: {
    name?: string | null;
  } | null;
};

type CustomerAccessResponse = {
  data?: {
    customer?: {
      companyContactProfiles?: Array<{
        roleAssignments?: {
          nodes?: CompanyLocationAssignment[] | null;
        } | null;
      }> | null;
    } | null;
  } | null;
};

const CUSTOMER_ACCESS_QUERY = `#graphql
  query CustomerB2BAccess($id: ID!) {
    customer(id: $id) {
      id
      companyContactProfiles {
        id
        roleAssignments(first: 100) {
          nodes {
            companyLocation {
              id
              name
              metafield(namespace: "custom", key: "searchspring") {
                value
              }
            }
            role {
              id
              name
            }
          }
        }
      }
    }
  }
`;

const CONTEXTUAL_PRICES_QUERY = `#graphql
  query VariantContextualPrices($ids: [ID!]!, $companyLocationId: ID!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        contextualPricing(context: { companyLocationId: $companyLocationId }) {
          price {
            amount
            currencyCode
          }
          compareAtPrice {
            amount
            currencyCode
          }
        }
      }
    }
  }
`;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
    await authenticate.public.appProxy(request);
  } catch (error) {
    return json(
      {
        ok: false,
        error: "App proxy authentication failed",
        detail: error instanceof Error ? error.message : String(error),
      },
      401,
    );
  }

  const url = new URL(request.url);

  const shop = url.searchParams.get("shop");
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");
  const rawIds = url.searchParams.get("ids") || "";
  const requestedGroup = normaliseGroup(url.searchParams.get("group"));

  if (!shop) {
    return json({ ok: false, error: "Missing shop parameter" }, 400);
  }

  let admin;

  try {
    const auth = await unauthenticated.admin(shop);
    admin = auth.admin;
} catch (error) {
  console.error("Could not create Admin API client", error);

  return json(
    {
      ok: false,
      error: "Could not create Admin API client",
        detail: error instanceof Error ? error.message : String(error),
        hint: "Make sure the app is installed on this store and the app is running.",
      },
      500,
    );
  }

  if (!rawIds) {
    return json({ ok: false, error: "Missing ids parameter" }, 400);
  }

  /*
   * Preserve existing guest behaviour:
   * public/guest shoppers receive no contextual B2B prices.
   */
  if (!loggedInCustomerId) {
    return json({});
  }

  if (!requestedGroup) {
    return json(
      {
        ok: false,
        error: "Missing group parameter",
      },
      400,
    );
  }

  const requestedIds = rawIds
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (!requestedIds.length) {
    return json({ ok: false, error: "No valid ids supplied" }, 400);
  }

  let allowedLocations: Array<{
    gid: string;
    id: string | null;
    name: string;
    group: string | null;
    role: string;
  }> = [];

  try {
    const customerGid = numericToGid("Customer", loggedInCustomerId);

    const accessResponse = await admin.graphql(CUSTOMER_ACCESS_QUERY, {
      variables: { id: customerGid },
    });

      const accessJson =
      (await accessResponse.json()) as CustomerAccessResponse;

    const assignments =
      accessJson.data?.customer?.companyContactProfiles?.flatMap(
        (profile) => profile.roleAssignments?.nodes ?? [],
      ) ?? [];

    /*
     * A customer can potentially have more than one role assignment
     * for the same company location. Deduplicate by Shopify location GID.
     */
    const locationsByGid = new Map<
      string,
      {
        gid: string;
        id: string | null;
        name: string;
        group: string | null;
        role: string;
      }
    >();

    for (const assignment of assignments) {
      const location = assignment?.companyLocation;

      if (!location?.id) {
        continue;
      }

      locationsByGid.set(location.id, {
        gid: location.id,
        id: gidToNumericId(location.id),
        name: location.name ?? "Unnamed company location",
        group: normaliseGroup(location.metafield?.value),
        role: assignment.role?.name ?? "unknown",
      });
    }

    allowedLocations = Array.from(locationsByGid.values());
} catch (error) {
  console.error("Could not load B2B location access", error);

  return json(
    {
      ok: false,
      error: "Could not load B2B location access",
        detail: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  }

  /*
   * The browser supplies group=haben, but it is only a request hint.
   * The server validates it against locations the authenticated Shopify
   * customer is actually authorised to access.
   */
  const matchedLocations = allowedLocations.filter(
    (location) => location.group === requestedGroup,
  );

  if (!matchedLocations.length) {
    return json(
      {
        ok: false,
        error: "Unauthorized customer group",
        group: requestedGroup,
        allowedLocations,
      },
      403,
    );
  }

  /*
   * Contextual pricing requires one Shopify company location.
   * A single group must therefore map to exactly one allowed location.
   */
  if (matchedLocations.length > 1) {
    return json(
      {
        ok: false,
        error: "Ambiguous customer group mapping",
        group: requestedGroup,
        message:
          "More than one authorised company location uses this group. " +
          "Each customer group must map to one company location for contextual pricing.",
        allowedLocations: matchedLocations,
      },
      409,
    );
  }

  const selectedLocationGid = matchedLocations[0].gid;

  const variantGids = requestedIds.map((id) =>
    numericToGid("ProductVariant", id),
  );

  try {
    const priceResponse = await admin.graphql(CONTEXTUAL_PRICES_QUERY, {
      variables: {
        ids: variantGids,
        companyLocationId: selectedLocationGid,
      },
    });

    const priceJson = await priceResponse.json();
    const nodes = priceJson?.data?.nodes ?? [];

    const result: Record<
      string,
      {
        price: number;
        compare_at_price?: number;
      }
    > = {};

    for (let index = 0; index < requestedIds.length; index++) {
      const sourceId = requestedIds[index];
      const node = nodes[index];

      const amount = node?.contextualPricing?.price?.amount;
      const compareAt = node?.contextualPricing?.compareAtPrice?.amount;

      if (amount != null) {
        result[sourceId] = {
          price: Number(amount),
          ...(compareAt != null
            ? { compare_at_price: Number(compareAt) }
            : {}),
        };
      }
    }

    return json(result);
 } catch (error) {
  console.error("Failed to load contextual prices", error);

  return json(
    {
      ok: false,
      error: "Failed to load contextual prices",
        detail: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  }
};