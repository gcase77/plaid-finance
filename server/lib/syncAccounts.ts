import type { UserScopedPrisma } from "./prisma";

type PlaidAccount = {
  account_id: string;
  name?: string | null;
  official_name?: string | null;
  type?: string | null;
  subtype?: string | null;
  balances?: unknown;
  mask?: string | null;
  holder_category?: string | null;
};

const accountFields = (account: PlaidAccount) => ({
  name: account.name ?? null,
  official_name: account.official_name ?? null,
  type: account.type ?? null,
  subtype: account.subtype ?? null,
  balances: (account.balances as any) ?? null,
  mask: account.mask ?? null,
  holder_category: account.holder_category ?? null
});

/** Insert new Plaid accounts and update existing ones. Local accounts missing from Plaid are kept. */
export async function syncItemAccounts(
  prisma: UserScopedPrisma,
  userId: string,
  itemId: string,
  plaidAccounts: PlaidAccount[]
) {
  const dbAccounts = await prisma.accounts.findMany({ where: { item_id: itemId }, select: { id: true } });
  const dbIds = new Set(dbAccounts.map((a) => a.id));
  const plaidById = new Map(plaidAccounts.map((a) => [a.account_id, a]));
  const toCreate = plaidAccounts.filter((a) => !dbIds.has(a.account_id));
  const toUpdate = dbAccounts.filter((a) => plaidById.has(a.id));

  await prisma.$transaction(async (tx) => {
    if (toCreate.length) {
      await tx.accounts.createMany({
        data: toCreate.map((account) => ({
          id: account.account_id,
          item_id: itemId,
          user_id: userId,
          ...accountFields(account)
        }))
      });
    }
    for (const dbAccount of toUpdate) {
      await tx.accounts.updateMany({
        where: { id: dbAccount.id, item_id: itemId },
        data: accountFields(plaidById.get(dbAccount.id)!)
      });
    }
  });

  return {
    added_accounts: toCreate.length,
    updated_accounts: toUpdate.length,
    missing_accounts: dbAccounts.length - toUpdate.length
  };
}
