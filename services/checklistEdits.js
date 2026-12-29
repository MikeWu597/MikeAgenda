// A full edit can remove children, so require the exact snapshot the user started with.
async function saveChecklistItems(manager, checklistID, original, items) {
    const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
    const invalid = () => fail(400, '更新检查项失败');
    const stale = () => fail(409, '更新检查表失败');
    if (!Number.isSafeInteger(checklistID) || checklistID < 1 ||
        !Array.isArray(original) || !Array.isArray(items)) invalid();

    // SQLite returns 0/1 and Codable sends Bool. Normalize only these exact
    // representations so a missing or malformed flag cannot clear a saved check.
    function normalize(item) {
        if (!item || typeof item !== 'object') invalid();
        if (item.id == null && item.checked === undefined) return { ...item, checked: false };
        if (![0, 1, false, true].includes(item.checked)) invalid();
        return { ...item, checked: Boolean(item.checked) };
    }
    original = original.map(normalize);
    items = items.map(normalize);
    const db = manager.store;
    return db.transaction(true, async () => {
        const list = await manager.getChecklistDetails(checklistID);
        if (!list) fail(404, '检查表未找到');
        if (original.length !== list.items.length || list.items.some((row, index) => {
            const item = original[index];
            return !item || row.id !== item.id || row.name !== item.name ||
                row.order_index !== item.order_index || Boolean(row.checked) !== item.checked;
        })) stale();

        const existing = new Map(list.items.map(row => [row.id, row]));
        const retained = new Set();
        for (const item of items) {
            if (!item || typeof item.name !== 'string' || !item.name.trim() ||
                typeof item.checked !== 'boolean') invalid();
            if (item.id != null) {
                if (!existing.has(item.id) || retained.has(item.id)) invalid();
                retained.add(item.id);
            }
        }
        // Preserve nonconsecutive order values on a rename or a check-only edit.
        const reorder = list.items.length !== items.length || items.some((item, i) => item.id !== list.items[i].id);
        for (const row of list.items) {
            if (!retained.has(row.id)) await manager.deleteChecklistItem(row.id);
        }
        for (const [i, item] of items.entries()) {
            const row = existing.get(item.id);
            const order = reorder ? i : row.order_index;
            if (!row) {
                await db.run(`INSERT INTO checklist_item (checklist_id, name, order_index, checked)
                    VALUES (?, ?, ?, ?)`, [checklistID, item.name, order, Number(item.checked)]);
            } else if (row.name !== item.name || row.order_index !== order || Boolean(row.checked) !== item.checked) {
                await manager.updateChecklistItem(item.id, item.name, order, item.checked);
            }
        }
        return manager.getChecklistDetails(checklistID);
    });
}

module.exports = saveChecklistItems;
