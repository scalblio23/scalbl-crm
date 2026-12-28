// Contacts tabs added before they have any leads (a tab otherwise
// only exists while a lead carries that tag — see contact_tabs in
// server/db.js). Leads sync into a tab by its exact name as their tag.
//
//   GET                 → { tabs: [name] }
//   POST { name }       → { tabs }   adds a tab (internal roles and the API key)
import { ensureSchema, getContactTabs, addContactTab } from "../server/db.js";
import { requireAuth, forbidClientRole } from "../server/auth.js";

export default async function handler(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return;
  if (forbidClientRole(user, res)) return;
  try {
    await ensureSchema();
    if (req.method === "GET") return res.status(200).json({ tabs: await getContactTabs() });
    if (req.method === "POST") {
      const name = String(req.body?.name || "").trim().replace(/\s+/g, " ");
      if (!name) return res.status(400).json({ error: "Give the tab a name." });
      if (name.length > 100) return res.status(400).json({ error: "That name is too long (100 characters max)." });
      return res.status(201).json({ tabs: await addContactTab(name) });
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("[api/contact-tabs]", err);
    return res.status(err.status || 500).json({ error: err.message || "Database error" });
  }
}
