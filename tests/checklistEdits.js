const assert = require('assert').strict;
const SQLiteManager = require('../services/SQLiteManager');
const save = require('../services/checklistEdits');

async function main() {
    const manager = new SQLiteManager(':memory:');
    await manager.init();
    const db = manager.store;
    const id = await manager.createChecklist('清单', 0);
    const load = async () => (await manager.getChecklistDetails(id)).items.map(item => ({
        ...item, checked: Boolean(item.checked)
    }));
    try {
        const first = await manager.createChecklistItem(id, 'A', 3);
        const second = await manager.createChecklistItem(id, 'B', 5);
        await manager.updateChecklistItemStatus(first, true);
        const original = await load();
        await save(manager, id, original, original);
        assert.deepEqual(await load(), original);
        const renamed = [{ ...original[0], name: 'A2' }, original[1]];
        await save(manager, id, original, renamed);
        assert.deepEqual(await load(), renamed);
        await assert.rejects(save(manager, id, original, []), { status: 409 });
        await assert.rejects(save(manager, id, renamed, [renamed[0], renamed[0]]), { status: 400 });
        await assert.rejects(save(manager, id, renamed, [{ ...renamed[0], id: first + 100 }]), { status: 400 });
        await db.run(`CREATE TRIGGER fail_second BEFORE INSERT ON checklist_item
            WHEN NEW.name='fail' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
        await assert.rejects(save(manager, id, renamed, [
            { name: 'new', checked: false }, { name: 'fail', checked: false }
        ]), /simulated failure/);
        assert.deepEqual(await load(), renamed);
        const changed = [renamed[1], renamed[0], { name: 'new', checked: false }];
        await save(manager, id, renamed, changed);
        const ordered = await load();
        assert.deepEqual(ordered.map(r => r.order_index), [0, 1, 2]);
        assert.equal(ordered[0].id, second);
        assert.equal(ordered[1].id, first);
        assert.equal(ordered[1].checked, true);
        const results = await Promise.allSettled([save(manager, id, ordered, renamed), save(manager, id, ordered, [])]);
        assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
        assert.equal((await manager.getChecklists())[0].items.length, 2);
        await manager.deleteChecklist(id);
        assert.equal(await manager.createChecklistItem(id, 'orphan', 0), null);
        assert.deepEqual(await db.all('SELECT * FROM checklist_item'), []);
        console.log('Checklist edits passed: identity, order, rollback, concurrency, foreign keys');
    } finally {
        manager.close();
    }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
