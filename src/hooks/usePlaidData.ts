import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Item, Account } from "../components/types";
import { buildAuthHeaders } from "../lib/auth";
import { ENTITLEMENTS_QUERY_KEY, isPaymentRequiredPayload, type PaymentRequiredReason } from "../lib/entitlements";

const PLAID_LINK_TOKEN_KEY = "plaid_link_token";
const PLAID_UPDATE_ITEM_KEY = "plaid_link_update_item";

export type DeleteItemResult =
  | { ok: true; plaidRemoved: boolean; plaidError?: string }
  | { ok: false; error: string };
export type RefreshAccountsResult =
  | { ok: true; updatedAccounts: number; addedAccounts: number }
  | { ok: false; error: string; code?: string };
export type LinkBankResult =
  | { ok: true }
  | { ok: false; paymentRequired: true; reason: PaymentRequiredReason }
  | { ok: false; paymentRequired?: false; error: string };
export type LinkBankFailureCallback = (error: string) => void;
export type UpdateItemCallbacks = {
  onSuccess?: () => void;
  onFailure?: LinkBankFailureCallback;
};

type UsePlaidDataReturn = {
  items: Item[];
  accountsByItem: Record<string, Account[]>;
  loadingItems: boolean;
  loadItems: (userId?: string | null, token?: string | null) => Promise<void>;
  linkBank: (daysRequested?: number, onExchangeFailure?: LinkBankFailureCallback) => Promise<LinkBankResult>;
  updateItem: (itemId: string, callbacks?: UpdateItemCallbacks) => Promise<LinkBankResult>;
  deleteItem: (itemId: string) => Promise<DeleteItemResult>;
  refreshItemAccounts: (itemId: string) => Promise<RefreshAccountsResult>;
};

const clearLinkSession = () => {
  sessionStorage.removeItem(PLAID_LINK_TOKEN_KEY);
  sessionStorage.removeItem(PLAID_UPDATE_ITEM_KEY);
};

export function usePlaidData(userId: string | null, token: string | null): UsePlaidDataReturn {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<Item[]>([]);
  const [accountsByItem, setAccountsByItem] = useState<Record<string, Account[]>>({});
  const [loadingItems, setLoadingItems] = useState(false);
  const exchangeFailureRef = useRef<LinkBankFailureCallback | undefined>(undefined);
  const updateSuccessRef = useRef<(() => void) | undefined>(undefined);

  const invalidateEntitlements = () =>
    queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_QUERY_KEY });

  const fetchWithAuth = async (url: string, options: RequestInit = {}, tokenOverride?: string | null) => {
    const resolvedToken = tokenOverride || token;
    return fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), ...buildAuthHeaders(resolvedToken) }
    });
  };

  const loadItems = async (uid?: string | null, tk?: string | null) => {
    if (!(uid || userId)) return;
    setLoadingItems(true);
    try {
      const itemsRes = await fetchWithAuth("/api/items", {}, tk);
      const nextItems = itemsRes.ok ? ((await itemsRes.json()) as Item[]) : [];
      setItems(nextItems);
      const byItem: Record<string, Account[]> = {};
      await Promise.all(
        nextItems.map(async (item) => {
          const r = await fetchWithAuth(`/api/${item.id}/accounts`, {}, tk);
          byItem[item.id] = r.ok ? ((await r.json()) as Account[]) : [];
        })
      );
      setAccountsByItem(byItem);
    } finally {
      setLoadingItems(false);
    }
  };

  const reportFailure = async (res: Response, fallback: string, onFailure?: LinkBankFailureCallback) => {
    const data = await res.json().catch(() => ({})) as { error?: string };
    (onFailure ?? exchangeFailureRef.current)?.(data.error || `${fallback} (${res.status})`);
  };

  const finishLink = async (publicToken: string, tk?: string | null, uid?: string | null) => {
    const updateItemId = sessionStorage.getItem(PLAID_UPDATE_ITEM_KEY);
    clearLinkSession();
    if (updateItemId) {
      const completeRes = await fetchWithAuth("/api/link/update/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: updateItemId })
      }, tk);
      if (completeRes.ok) {
        await loadItems(uid, tk);
        updateSuccessRef.current?.();
      } else {
        await reportFailure(completeRes, "Item update failed");
      }
      return;
    }
    const exchangeRes = await fetchWithAuth("/api/link/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicToken })
    }, tk);
    if (exchangeRes.ok) {
      await loadItems(uid, tk);
      await invalidateEntitlements();
    } else {
      await reportFailure(exchangeRes, "Token exchange failed");
    }
  };

  const openLink = (linkToken: string, opts?: { receivedRedirectUri?: string; updateItemId?: string; uid?: string | null; tk?: string | null }) => {
    sessionStorage.setItem(PLAID_LINK_TOKEN_KEY, linkToken);
    if (opts?.updateItemId) sessionStorage.setItem(PLAID_UPDATE_ITEM_KEY, opts.updateItemId);
    else sessionStorage.removeItem(PLAID_UPDATE_ITEM_KEY);
    return window.Plaid!.create({
      token: linkToken,
      receivedRedirectUri: opts?.receivedRedirectUri,
      onSuccess: async (publicToken: string) => {
        await finishLink(publicToken, opts?.tk, opts?.uid);
        if (opts?.receivedRedirectUri) window.history.replaceState({}, "", window.location.pathname);
      },
      onExit: () => {
        clearLinkSession();
        if (opts?.receivedRedirectUri) window.history.replaceState({}, "", window.location.pathname);
      }
    });
  };

  useEffect(() => {
    if (!userId || !token || !window.Plaid) return;
    if (!new URLSearchParams(window.location.search).get("oauth_state_id")) return;
    const linkToken = sessionStorage.getItem(PLAID_LINK_TOKEN_KEY);
    if (!linkToken) return;
    const handler = openLink(linkToken, {
      receivedRedirectUri: window.location.href,
      updateItemId: sessionStorage.getItem(PLAID_UPDATE_ITEM_KEY) || undefined,
      uid: userId,
      tk: token
    });
    handler.open();
    return () => handler.exit?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- OAuth return after session restore; omit loadItems/fetchWithAuth
  }, [userId, token]);

  const requestLinkToken = async (body: Record<string, unknown>) => {
    const linkTokenRes = await fetchWithAuth("/api/link/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await linkTokenRes.json().catch(() => ({}));
    if (linkTokenRes.status === 403 && isPaymentRequiredPayload(data)) {
      return { ok: false as const, paymentRequired: true as const, reason: (data.reason === "sync" ? "sync" : "add_bank") as PaymentRequiredReason };
    }
    if (!linkTokenRes.ok) {
      return { ok: false as const, error: (data as { error?: string })?.error || `Link token failed (${linkTokenRes.status})` };
    }
    if (!(data as { link_token?: string })?.link_token || !window.Plaid) {
      return { ok: false as const, error: "Plaid Link is unavailable" };
    }
    return { ok: true as const, linkToken: (data as { link_token: string }).link_token };
  };

  const linkBank = async (daysRequested = 730, onExchangeFailure?: LinkBankFailureCallback): Promise<LinkBankResult> => {
    if (!userId) return { ok: false, error: "Not signed in" };
    const sanitizedDaysRequested = Math.min(730, Math.max(1, Number.isFinite(daysRequested) ? Math.floor(daysRequested) : 730));
    const tokenRes = await requestLinkToken({ daysRequested: sanitizedDaysRequested });
    if (!tokenRes.ok) return tokenRes;
    exchangeFailureRef.current = onExchangeFailure;
    updateSuccessRef.current = undefined;
    openLink(tokenRes.linkToken).open();
    return { ok: true };
  };

  const updateItem = async (itemId: string, callbacks?: UpdateItemCallbacks): Promise<LinkBankResult> => {
    if (!userId) return { ok: false, error: "Not signed in" };
    const tokenRes = await requestLinkToken({ itemId });
    if (!tokenRes.ok) return tokenRes;
    exchangeFailureRef.current = callbacks?.onFailure;
    updateSuccessRef.current = callbacks?.onSuccess;
    openLink(tokenRes.linkToken, { updateItemId: itemId }).open();
    return { ok: true };
  };

  const deleteItem = async (itemId: string): Promise<DeleteItemResult> => {
    if (!token) return { ok: false, error: "Not signed in" };
    const res = await fetchWithAuth(`/api/items/${encodeURIComponent(itemId)}/delete_all`, { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      plaid_removed?: boolean;
      plaid_error?: string;
    };
    if (!res.ok) return { ok: false, error: data?.error || `Delete failed (${res.status})` };
    await loadItems();
    await invalidateEntitlements();
    return { ok: true, plaidRemoved: data.plaid_removed !== false, plaidError: data.plaid_error };
  };

  const refreshItemAccounts = async (itemId: string): Promise<RefreshAccountsResult> => {
    const res = await fetchWithAuth(`/api/${encodeURIComponent(itemId)}/accounts/refresh`, { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; updated_accounts?: number; added_accounts?: number };
    if (!res.ok) return { ok: false as const, error: data.error || `Refresh failed (${res.status})`, code: data.code };
    await loadItems();
    return {
      ok: true as const,
      updatedAccounts: typeof data.updated_accounts === "number" ? data.updated_accounts : 0,
      addedAccounts: typeof data.added_accounts === "number" ? data.added_accounts : 0
    };
  };

  return {
    items,
    accountsByItem,
    loadingItems,
    loadItems,
    linkBank,
    updateItem,
    deleteItem,
    refreshItemAccounts
  };
}
