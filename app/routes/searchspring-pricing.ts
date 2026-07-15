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
  const requestedLocationId = url.searchParams.get("company_location_id");
  const rawIds = url.searchParams.get("ids") || "";

  if (!shop) {
    return json({ ok: false, error: "Missing shop parameter" }, 400);
  }

  let admin;
  try {
    const auth = await unauthenticated.admin(shop);
    admin = auth.admin;
  } catch (error) {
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

  if (!loggedInCustomerId) {
    return json({});
  }

  const requestedIds = rawIds
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!requestedIds.length) {
    return json({ ok: false, error: "No valid ids supplied" }, 400);
  }

  let allowedLocations: Array<{
    gid: string;
    id: string | null;
    name: string;
    role: string;
  }> = [];

  try {
    const customerGid = numericToGid("Customer", loggedInCustomerId);
    const accessResponse = await admin.graphql(CUSTOMER_ACCESS_QUERY, {
      variables: { id: customerGid },
    });
    const accessJson = await accessResponse.json();

    const assignments =
      accessJson?.data?.customer?.companyContactProfiles?.flatMap(
        (profile: any) => profile.roleAssignments?.nodes ?? [],
      ) ?? [];

    allowedLocations = assignments.map((assignment: any) => ({
      gid: assignment.companyLocation.id,
      id: gidToNumericId(assignment.companyLocation.id),
      name: assignment.companyLocation.name,
      role: assignment.role?.name ?? "unknown",
    }));
  } catch (error) {
    return json(
      {
        ok: false,
        error: "Could not load B2B location access",
        detail: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  }

  let selectedLocationGid: string | null = null;

  if (requestedLocationId) {
    const matched = allowedLocations.find(
      (location) => location.id === requestedLocationId,
    );

    if (!matched) {
      return json(
        {
          ok: false,
          error: "Unauthorized company location",
          allowedLocations,
        },
        403,
      );
    }

    selectedLocationGid = matched.gid;
  } else if (allowedLocations.length === 1) {
    selectedLocationGid = allowedLocations[0].gid;
  } else {
    return json(
      {
        ok: false,
        error: "Missing company_location_id",
        allowedLocations,
      },
      400,
    );
  }

  const variantGids = requestedIds.map((id) => numericToGid("ProductVariant", id));

  try {
    const priceResponse = await admin.graphql(CONTEXTUAL_PRICES_QUERY, {
      variables: {
        ids: variantGids,
        companyLocationId: selectedLocationGid,
      },
    });

    const priceJson = await priceResponse.json();
    const nodes = priceJson?.data?.nodes ?? [];

    const result: Record<string, { price: number; compare_at_price?: number }> = {};

    for (let i = 0; i < requestedIds.length; i++) {
      const sourceId = requestedIds[i];
      const node = nodes[i];

      const amount = node?.contextualPricing?.price?.amount;
      const compareAt = node?.contextualPricing?.compareAtPrice?.amount;

      if (amount != null) {
        result[sourceId] = {
          price: Number(amount),
          ...(compareAt != null ? { compare_at_price: Number(compareAt) } : {}),
        };
      }
    }

    return json(result);
  } catch (error) {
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
