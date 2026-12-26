import express from "express";
import { plaid } from "../lib/plaid";
import { getInstitutionMetadata } from "../lib/institutions";
import { syncItemAccounts } from "../lib/syncAccounts";
import type { ServerRequest } from "../middleware/auth";

const router = express.Router();

router.get("/:itemId/accounts", async (req, res) => {
  const accounts = await (req as unknown as ServerRequest).prisma.accounts.findMany({ where: { item_id: req.params.itemId } });
  res.json(accounts);
});

router.post("/:itemId/accounts/refresh", async (req, res) => {
  const { prisma, user } = req as unknown as ServerRequest;
  const { itemId } = req.params;

  try {
    const item = await prisma.items.findFirst({
      where: { id: itemId },
      select: { access_token: true, institution_id: true }
    });

    if (!item) return res.status(404).json({ error: "Item not found" });
    if (!item.access_token) return res.status(400).json({ error: "Item access token not found" });

    const plaidAccounts = (await plaid.accountsGet({ access_token: item.access_token })).data.accounts;
    const synced = await syncItemAccounts(prisma, user.id, itemId, plaidAccounts);

    const institution = await getInstitutionMetadata(item.institution_id);
    if (institution) {
      await prisma.items.update({
        where: { id: itemId },
        data: {
          inst_url: institution.url ?? null,
          inst_logo: institution.logo ?? null,
          inst_color: institution.primary_color ?? null
        }
      });
    }

    return res.json({ success: true, item_id: itemId, ...synced });
  } catch (e: any) {
    const code = e?.response?.data?.error_code;
    if (code === "ITEM_LOGIN_REQUIRED") {
      return res.status(409).json({
        error: "This bank connection needs to be updated",
        code
      });
    }
    return res.status(500).json({ error: e.response?.data?.error_message || e.message });
  }
});

export default router;
