import type { Store } from "./store.js";

export async function disconnectAndWipe(store: Store, userId: string): Promise<void> {
  store.discardPendingTagAliases(userId);
  const account = await store.getAccount(userId);
  if (account) {
    const token = store.accountToken(account);
    try {
      await store.wuzapi.logout(token);
    } catch {
      try {
        await store.wuzapi.disconnect(token);
      } catch {
        // segue o apagamento local mesmo se o WuzAPI já estiver fora
      }
    }
    if (account.wuzapi_user_id) {
      try {
        await store.wuzapi.deleteUserFull(account.wuzapi_user_id);
      } catch {
        // o apagamento local não depende do delete remoto
      }
    }
  }

  // Espera uma importação de HistorySync em andamento terminar antes de apagar, para ela não regravar depois.
  await store.withUserQueue(userId, async () => {
    store.cancelOutboundWebhookForUser(userId);
    await store.messages.clearUser(userId);
    store.clearOnDemandState(userId);
    await store.db.query("DELETE FROM outbound_webhook_deliveries WHERE user_id = $1", [userId]);
    await store.db.query("DELETE FROM outbound_webhooks WHERE user_id = $1", [userId]);
  });
  await store.mediaUploads.cleanupUser(userId).catch(() => undefined);
  await store.db.query("DELETE FROM chats WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM pending_sync_anchors WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM send_log WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM mcp_call_log WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM feedback WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM oauth_tokens WHERE user_id = $1", [userId]);
  await store.db.query("DELETE FROM oauth_codes WHERE user_id = $1", [userId]);
  // Último passo: numa única transação travando users, apaga os dados de tags e a
  // conta nesta ordem (vínculos do webhook antes das tags por causa de RESTRICT) e
  // restaura a preferência padrão. Nenhuma escrita concorrente de tags sobrevive:
  // todas exigem wa_accounts sob o mesmo lock de users.
  await store.withTagWriteLock(userId, () =>
    store.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
      await tx.query("DELETE FROM outbound_webhook_tags WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM chat_tags WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM tags WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM chat_tag_aliases WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM assistant_tag_activity WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM wa_accounts WHERE user_id = $1", [userId]);
      await tx.query("UPDATE users SET assistant_tags_enabled = TRUE WHERE id = $1", [userId]);
    }),
  );
  store.discardPendingTagAliases(userId);
}
