import express from "express";
import { logger } from "../logger";
import { plaid } from "../lib/plaid";
import { getInstitutionMetadata } from "../lib/institutions";
import {
  getEntitlements,
  paymentRequiredPayload
} from "../lib/entitlements";
import type { ServerRequest } from "../middleware/auth";

const router = express.Router();

const plaidError = (e: any) => e?.response?.data?.error_message || e.message;
const plaidCode = (e: any) => e?.response?.data?.error_code || e?.message;

const linkBase = (userId: string) => {
  const req: any = {
    user: { client_user_id: userId },
    client_name: "Funds ^ Up",
    language: "en",
    country_codes: ["US"]
  };
  if (process.env.PLAID_REDIRECT_URI) req.redirect_uri = process.env.PLAID_REDIRECT_URI;
  return req;
};

router.post("/link/token", async (req, res) => {
  try {
    const { user, prisma } = req as unknown as ServerRequest;
    const userId = user.id;
    const itemId = typeof req.body?.itemId === "string" ? req.body.itemId.trim() : "";

    if (itemId) {
      const item = await prisma.items.findFirst({
        where: { id: itemId },
        select: { access_token: true }
      });
      if (!item) return res.status(404).json({ error: "Item not found" });
      if (!item.access_token) return res.status(400).json({ error: "Item access token not found" });
      const { data } = await plaid.linkTokenCreate({ ...linkBase(userId), access_token: item.access_token });
      logger.log("info", `update-mode link token created for item ${itemId}`);
      return res.json(data);
    }

    const entitlements = await getEntitlements(prisma, userId);
    if (!entitlements.can_add_bank) {
      return res.status(403).json(paymentRequiredPayload("add_bank"));
    }
    const requestedDays = Number(req.body?.daysRequested);
    const daysRequested = Number.isFinite(requestedDays)
      ? Math.min(730, Math.max(1, Math.floor(requestedDays)))
      : 730;
    const { data } = await plaid.linkTokenCreate({
      ...linkBase(userId),
      products: ["transactions"],
      transactions: { days_requested: daysRequested }
    });
    logger.log("info", `link token created (${daysRequested} days requested)`);
    res.json(data);
  } catch (e: any) {
    logger.log("error", `link token creation failed: ${plaidCode(e)}`);
    res.status(500).json({ error: plaidError(e) });
  }
});

router.post("/link/update/complete", async (req, res) => {
  try {
    const { prisma } = req as unknown as ServerRequest;
    const itemId = typeof req.body?.itemId === "string" ? req.body.itemId.trim() : "";
    if (!itemId) return res.status(400).json({ error: "itemId required" });

    const item = await prisma.items.findFirst({
      where: { id: itemId },
      select: { access_token: true, institution_id: true }
    });
    if (!item) return res.status(404).json({ error: "Item not found" });
    if (!item.access_token) return res.status(400).json({ error: "Item access token not found" });

    const itemData = (await plaid.itemGet({ access_token: item.access_token })).data.item;
    if (itemData.error?.error_code === "ITEM_LOGIN_REQUIRED") {
      return res.status(409).json({
        error: "Bank connection still needs to be updated",
        code: "ITEM_LOGIN_REQUIRED"
      });
    }

    const institution = await getInstitutionMetadata(itemData.institution_id ?? item.institution_id);
    await prisma.items.update({
      where: { id: itemId },
      data: {
        institution_id: itemData.institution_id ?? item.institution_id,
        institution_name: itemData.institution_name ?? undefined,
        inst_url: institution?.url ?? undefined,
        inst_logo: institution?.logo ?? undefined,
        inst_color: institution?.primary_color ?? undefined,
        consented_products: itemData.consented_products ?? undefined,
        consented_data_scopes: itemData.consented_data_scopes ?? undefined,
        consented_use_cases: itemData.consented_use_cases ?? undefined,
        consent_expiration_time: itemData.consent_expiration_time ?? null,
        available_products: itemData.available_products ?? undefined,
        billed_products: itemData.billed_products ?? undefined,
        products: itemData.products ?? undefined
      }
    });

    try {
      const plaidAccounts = (await plaid.accountsGet({ access_token: item.access_token })).data.accounts;
      const dbAccounts = await prisma.accounts.findMany({ where: { item_id: itemId }, select: { id: true } });
      const plaidById = new Map(plaidAccounts.map((a) => [a.account_id, a]));
      const updates = dbAccounts.flatMap((dbAccount) => {
        const plaidAccount = plaidById.get(dbAccount.id);
        if (!plaidAccount) return [];
        return [prisma.accounts.updateMany({
          where: { id: dbAccount.id, item_id: itemId },
          data: {
            name: plaidAccount.name ?? null,
            official_name: plaidAccount.official_name ?? null,
            balances: (plaidAccount.balances as any) ?? null
          }
        })];
      });
      if (updates.length) await prisma.$transaction(updates);
    } catch (acctErr: any) {
      logger.log("error", `account refresh after item update failed: ${plaidCode(acctErr)}`);
    }

    logger.log("info", `item update completed for ${itemId}`);
    res.json({ success: true, item_id: itemId });
  } catch (e: any) {
    logger.log("error", `item update complete failed: ${plaidCode(e)}`);
    const code = e?.response?.data?.error_code;
    res.status(code === "ITEM_LOGIN_REQUIRED" ? 409 : 500).json({
      error: plaidError(e),
      ...(code ? { code } : {})
    });
  }
});

router.post("/link/exchange", async (req, res) => {
  try {
    const { prisma, user } = req as unknown as ServerRequest;
    const userId = user.id;
    const { publicToken } = req.body;
    if (!publicToken) return res.status(400).json({ error: "publicToken required" });

    if (!(await getEntitlements(prisma, userId)).can_add_bank) {
      return res.status(403).json(paymentRequiredPayload("add_bank"));
    }

    const exchangeReq = { public_token: publicToken };
    const { data } = await plaid.itemPublicTokenExchange(exchangeReq);
    logger.log("info", "public token exchanged for new item");

    // Re-check after Plaid exchange in case of concurrent link attempts
    if (!(await getEntitlements(prisma, userId)).can_add_bank) {
      try {
        await plaid.itemRemove({ access_token: data.access_token });
      } catch (removeErr: any) {
        logger.log("error", `item removal after gated exchange failed: ${removeErr?.response?.data?.error_code || removeErr?.message}`);
      }
      return res.status(403).json(paymentRequiredPayload("add_bank"));
    }

    const itemReq = { access_token: data.access_token };
    const item = await plaid.itemGet(itemReq);
    logger.log("info", "item details fetched");

    const itemData = item.data.item;
    const institution = await getInstitutionMetadata(itemData.institution_id);
    await prisma.items.create({
      data: {
        id: data.item_id,
        user_id: userId,
        access_token: data.access_token,
        institution_id: itemData.institution_id ?? null,
        institution_name: itemData.institution_name ?? null,
        inst_url: institution?.url ?? null,
        inst_logo: institution?.logo ?? null,
        inst_color: institution?.primary_color ?? null,
        created_at: itemData.created_at ? new Date(itemData.created_at) : null,
        consented_products: itemData.consented_products ?? undefined,
        consented_data_scopes: itemData.consented_data_scopes ?? undefined,
        consented_use_cases: itemData.consented_use_cases ?? undefined,
        consent_expiration_time: itemData.consent_expiration_time ?? null,
        available_products: itemData.available_products ?? undefined,
        billed_products: itemData.billed_products ?? undefined,
        products: itemData.products ?? undefined
      }
    });

    const accountsReq = { access_token: data.access_token };
    const accounts = await plaid.accountsGet(accountsReq);
    logger.log("info", `accounts fetched for new item (${accounts.data.accounts.length} accounts)`);

    await prisma.accounts.createMany({
      data: accounts.data.accounts.map((account) => ({
        id: account.account_id,
        item_id: data.item_id,
        user_id: userId,
        name: account.name ?? null,
        official_name: account.official_name ?? null,
        type: account.type ?? null,
        subtype: account.subtype ?? null,
        balances: (account.balances as any) ?? undefined,
        mask: account.mask ?? null,
        holder_category: account.holder_category ?? null
      }))
    });

    res.json({ success: true });
  } catch (e: any) {
    logger.log("error", `link exchange failed: ${e?.response?.data?.error_code || e?.message}`);
    res.status(500).json({ error: e.response?.data?.error_message || e.message });
  }
});

export default router;
