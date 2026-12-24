/* ===========================================================
   GROCERY GANG 2.0 — ADMIN & AUTOMATIC RESTORE POINTS SUITE
   Loads after grocery-learning.js via window.GroceryGangAPI
   =========================================================== */

(() => {
    'use strict';

    const API = window.GroceryGangAPI;
    if (!API) {
        console.warn('GroceryGangAPI missing; Admin suite disabled.');
        return;
    }

    const {
        PREFIX, CONFIG, DEFAULT_SETTINGS, CATEGORIES, OTHER, LEARNING_CLOUD,
        $, el, btn, read, save, uid, toast, notify, downloadJson,
        dateLabel, timeLabel, rawNormalize, normalize, categoryFor
    } = API;

    const MAX_CLOUD_SNAPSHOTS = 20;
    const MAX_LOCAL_SNAPSHOTS = 15;
    const FIRESTORE_DOC_LIMIT = 1048576; // 1 MiB
    const AUTO_CHECKPOINT_EVERY = 5;
    const AUTO_CHECKPOINT_DAYS = 7;

    /* =======================================================
       LAYERED BACKUP ENGINE (IndexedDB + Firestore Subcollection)
       ======================================================= */

    const IDB_NAME = 'groceryGangBackupsDB';
    const IDB_STORE = 'snapshots';
    let idbPromise = null;
    let cloudBackupBlocked = false;
    let cachedSnapshots = [];

    function openIDB() {
        if (idbPromise) return idbPromise;
        if (!window.indexedDB) return Promise.resolve(null);
        idbPromise = new Promise(resolve => {
            try {
                const req = indexedDB.open(IDB_NAME, 1);
                req.onupgradeneeded = () => {
                    const database = req.result;
                    if (!database.objectStoreNames.contains(IDB_STORE)) {
                        database.createObjectStore(IDB_STORE, { keyPath: 'id' });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
        return idbPromise;
    }

    async function idbPut(record) {
        const database = await openIDB();
        if (!database) return false;
        return new Promise(resolve => {
            try {
                const tx = database.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).put(record);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch {
                resolve(false);
            }
        });
    }

    async function idbDelete(id) {
        const database = await openIDB();
        if (!database) return false;
        return new Promise(resolve => {
            try {
                const tx = database.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).delete(id);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch {
                resolve(false);
            }
        });
    }

    async function idbGetAll() {
        const database = await openIDB();
        if (!database) return [];
        return new Promise(resolve => {
            try {
                const tx = database.transaction(IDB_STORE, 'readonly');
                const req = tx.objectStore(IDB_STORE).getAll();
                req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
                req.onerror = () => resolve([]);
            } catch {
                resolve([]);
            }
        });
    }

    function autoDownloadEnabled() {
        return read(PREFIX + 'autoDownloadBackup', true) !== false;
    }

    function buildFullBackupPayload(reason = 'Manual backup') {
        const state = API.getState();
        return {
            version: 2,
            id: 'snap-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
            createdAt: Date.now(),
            exportedAt: new Date().toISOString(),
            reason,
            source: `${CONFIG.collection}/${CONFIG.document}`,
            itemCount: state.items.length,
            tripCount: state.trips.length,
            listData: JSON.parse(JSON.stringify(state)),
            learningData: {
                stores: JSON.parse(JSON.stringify(API.getStores())),
                learnedTrips: JSON.parse(JSON.stringify(API.getLearnedTrips())),
                aliases: JSON.parse(JSON.stringify(API.getAliases()))
            }
        };
    }

    async function createSnapshot(reason, options = {}) {
        const payload = buildFullBackupPayload(reason);

        // 1. Save locally to IndexedDB (always works offline)
        const localSaved = await idbPut(payload);
        if (localSaved) {
            const allLocal = (await idbGetAll()).sort((a, b) => b.createdAt - a.createdAt);
            for (const stale of allLocal.slice(MAX_LOCAL_SNAPSHOTS)) {
                await idbDelete(stale.id);
            }
        }

        // 2. Save to Firestore backups subcollection (cross-device restore points)
        let cloudSaved = false;
        const { ready, backupsCollection } = API.getFirebase();
        if (ready && backupsCollection && navigator.onLine !== false) {
            try {
                // Keep cloud snapshot slim by storing listData + metadata (within 1 MiB)
                const cloudRecord = {
                    id: payload.id,
                    version: 2,
                    createdAt: payload.createdAt,
                    exportedAt: payload.exportedAt,
                    reason: payload.reason,
                    source: payload.source,
                    itemCount: payload.itemCount,
                    tripCount: payload.tripCount,
                    listData: payload.listData
                };
                await backupsCollection.doc(payload.id).set(cloudRecord);
                cloudSaved = true;
                cloudBackupBlocked = false;

                // Prune older cloud snapshots past limit
                const snap = await backupsCollection.orderBy('createdAt', 'desc').get();
                if (snap.docs.length > MAX_CLOUD_SNAPSHOTS) {
                    const extras = snap.docs.slice(MAX_CLOUD_SNAPSHOTS);
                    await Promise.all(extras.map(d => d.ref.delete().catch(() => {})));
                }
            } catch (err) {
                console.warn('Cloud backup skipped (check Firestore rules for /backups):', err);
                if (err?.code === 'permission-denied') cloudBackupBlocked = true;
            }
        }

        // 3. Optional JSON file auto-download for nuclear operations
        if (options.downloadFile && autoDownloadEnabled()) {
            const slug = reason.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
            downloadJson(`grocery-gang-safety-${slug}-${new Date().toISOString().slice(0, 10)}.json`, payload);
        }

        save(PREFIX + 'lastSnapshotAt', payload.createdAt);
        await refreshSnapshotsList(false);
        return { payload, localSaved, cloudSaved };
    }

    async function loadMergedSnapshots() {
        const merged = new Map();

        const local = await idbGetAll();
        for (const s of local) {
            merged.set(s.id, { ...s, hasLocal: true, hasCloud: false });
        }

        const { ready, backupsCollection } = API.getFirebase();
        if (ready && backupsCollection && navigator.onLine !== false) {
            try {
                const snap = await backupsCollection.orderBy('createdAt', 'desc').limit(MAX_CLOUD_SNAPSHOTS).get();
                cloudBackupBlocked = false;
                snap.forEach(doc => {
                    const data = doc.data();
                    if (!data?.listData) return;
                    const id = data.id || doc.id;
                    const existing = merged.get(id);
                    if (existing) {
                        existing.hasCloud = true;
                    } else {
                        merged.set(id, { ...data, id, hasLocal: false, hasCloud: true });
                    }
                });
            } catch (err) {
                if (err?.code === 'permission-denied') cloudBackupBlocked = true;
            }
        }

        cachedSnapshots = [...merged.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return cachedSnapshots;
    }

    async function maybeAutoCheckpoint() {
        const tripsCount = API.getState().trips.length;
        const lastCount = read(PREFIX + 'lastAutoCheckpointTrips', 0);
        const lastAt = read(PREFIX + 'lastSnapshotAt', 0);
        const daysSince = (Date.now() - lastAt) / 86400000;

        if (tripsCount > 0 && (tripsCount - lastCount >= AUTO_CHECKPOINT_EVERY || daysSince >= AUTO_CHECKPOINT_DAYS)) {
            save(PREFIX + 'lastAutoCheckpointTrips', tripsCount);
            await createSnapshot(`Auto-checkpoint (${tripsCount} trips)`);
        }
    }

    /* =======================================================
       1. RESTORE POINTS, SIZE METER & SYNC QUEUE UI
       ======================================================= */

    function renderDocSizeMeter() {
        const state = API.getState();
        const bytes = new Blob([JSON.stringify(state)]).size;
        const pct = Math.min(100, (bytes / FIRESTORE_DOC_LIMIT) * 100);
        const kb = (bytes / 1024).toFixed(1);

        const bar = $('admin-size-bar');
        bar.style.width = Math.max(2, pct) + '%';
        bar.className = pct >= 80 ? 'danger' : pct >= 55 ? 'warn' : '';

        $('admin-size-text').textContent =
            `${kb} KB of 1,024 KB used (${pct.toFixed(1)}%) · ${state.items.length} active item(s), ${state.trips.length} trip(s).`;
    }

    async function refreshSnapshotsList(showToast = false) {
        const modeEl = $('admin-backup-mode');
        const listEl = $('admin-snapshots-list');

        const snaps = await loadMergedSnapshots();

        if (cloudBackupBlocked) {
            modeEl.textContent =
                'Saving restore points locally (IndexedDB). Add the /backups rule in Firebase Console to also sync restore points across devices.';
            modeEl.className = 'muted caution';
        } else {
            modeEl.textContent =
                'Layered protection active: Cloud (Firestore /backups) + Local (IndexedDB). Up to 20 cloud & 15 local snapshots kept.';
            modeEl.className = 'muted';
        }

        listEl.replaceChildren();
        if (!snaps.length) {
            listEl.appendChild(el('div', 'muted', 'No restore points yet. Tap Snapshot Now or perform any major action to create one automatically.'));
            if (showToast) toast('Snapshots refreshed.');
            return;
        }

        for (const snap of snaps) {
            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');

            const title = el('div', 'admin-row-title', snap.reason || 'Snapshot');
            const badgeText = snap.hasCloud && snap.hasLocal
                ? '☁️ + 📱'
                : snap.hasCloud ? '☁️ Cloud' : '📱 Local';
            title.appendChild(el('span', snap.hasCloud ? 'badge' : 'badge local', badgeText));

            const ts = snap.createdAt || Date.parse(snap.exportedAt) || Date.now();
            const itemsN = snap.itemCount ?? snap.listData?.items?.length ?? 0;
            const tripsN = snap.tripCount ?? snap.listData?.trips?.length ?? 0;
            const sub = el('div', 'admin-row-sub', `${dateLabel(ts)} at ${timeLabel(ts)} · ${itemsN} items, ${tripsN} trips`);
            main.append(title, sub);

            const actions = el('div', 'admin-row-actions');
            actions.append(
                btn('Restore', () => restoreFromSnapshot(snap), 'small-button find'),
                btn('JSON', () => downloadJson(`grocery-gang-snapshot-${new Date(ts).toISOString().slice(0, 10)}.json`, snap), 'small-button'),
                btn('✕', () => deleteSnapshot(snap), 'small-button danger')
            );

            row.append(main, actions);
            listEl.appendChild(row);
        }

        if (showToast) toast(`Loaded ${snaps.length} restore point(s).`);
    }

    async function restoreFromSnapshot(snap) {
        if (!snap?.listData) {
            toast('Snapshot is missing list data.');
            return;
        }
        const cur = API.getState();
        const incoming = API.normalizeState(snap.listData);
        const ts = snap.createdAt ? `${dateLabel(snap.createdAt)} ${timeLabel(snap.createdAt)}` : 'selected backup';

        const ok = confirm(
            `Restore database from "${snap.reason || 'Snapshot'}" (${ts})?\n\n` +
            `Current live: ${cur.items.length} items, ${cur.trips.length} trips\n` +
            `Restored:     ${incoming.items.length} items, ${incoming.trips.length} trips\n\n` +
            `A safety snapshot of your current live state will be saved automatically first.`
        );
        if (!ok) return;

        await createSnapshot('Before restore', { downloadFile: true });
        await API.queueOp({ type: 'replaceAll', data: incoming });

        if (snap.learningData && confirm('This backup also includes local store maps & learning trips. Restore those too?')) {
            applyLearningPayload(snap.learningData, false);
        }

        toast('Database restored! (Safety snapshot saved.)');
        renderAdmin();
    }

    async function deleteSnapshot(snap) {
        if (!confirm(`Delete restore point "${snap.reason}"?`)) return;
        await idbDelete(snap.id);
        const { ready, backupsCollection } = API.getFirebase();
        if (snap.hasCloud && ready && backupsCollection) {
            await backupsCollection.doc(snap.id).delete().catch(() => {});
        }
        await refreshSnapshotsList(false);
        toast('Restore point deleted.');
    }

    function applyLearningPayload(ld, merge = true) {
        if (!ld || typeof ld !== 'object') return;

        if (Array.isArray(ld.stores) && ld.stores.length) {
            if (merge) {
                const map = new Map(API.getStores().map(s => [s.id, s]));
                for (const s of ld.stores) {
                    if (!s?.id || !s?.name) continue;
                    const existing = map.get(s.id);
                    if (!existing) {
                        map.set(s.id, s);
                    } else {
                        map.set(s.id, {
                            ...existing,
                            calibration: { ...(existing.calibration || {}), ...(s.calibration || {}) }
                        });
                    }
                }
                API.setStores([...map.values()]);
            } else {
                API.setStores(ld.stores);
            }
        }

        if (Array.isArray(ld.learnedTrips)) {
            if (merge) {
                const map = new Map(API.getLearnedTrips().map(t => [t.id, t]));
                for (const t of ld.learnedTrips) {
                    if (t?.id && Array.isArray(t.events)) map.set(t.id, t);
                }
                API.setLearnedTrips([...map.values()]);
            } else {
                API.setLearnedTrips(ld.learnedTrips);
            }
        }

        if (ld.aliases && typeof ld.aliases === 'object') {
            API.setAliases(merge ? { ...API.getAliases(), ...ld.aliases } : { ...ld.aliases });
        }
    }

    function renderSyncQueue() {
        const ops = API.getPendingOps();
        const elStatus = $('admin-queue-status');
        if (!ops.length) {
            elStatus.textContent = '✓ All changes synced with Firebase (0 pending).';
            elStatus.className = 'muted good';
        } else {
            const types = ops.map(o => o.type).join(', ');
            elStatus.textContent = `⏳ ${ops.length} queued change(s): ${types}`;
            elStatus.className = 'muted caution';
        }
        $('admin-clear-queue').disabled = !ops.length;
    }

    $('admin-snapshot-now').onclick = async () => {
        const note = prompt('Optional label for this snapshot:', 'Manual snapshot');
        if (note === null) return;
        const res = await createSnapshot(note.trim() || 'Manual snapshot');
        toast(res.cloudSaved ? 'Snapshot saved to Cloud + Local!' : 'Snapshot saved locally!');
    };

    $('admin-refresh-snapshots').onclick = () => refreshSnapshotsList(true);

    $('admin-auto-download-toggle').onchange = e => {
        save(PREFIX + 'autoDownloadBackup', e.target.checked);
    };

    $('export-full-backup').onclick = () => {
        const payload = buildFullBackupPayload('Manual JSON export');
        downloadJson(`grocery-gang-FULL-backup-${new Date().toISOString().slice(0, 10)}.json`, payload);
        toast('Full backup downloaded!');
    };

    $('export-learning').onclick = () => {
        if (!confirm('This file contains store coordinates and shopping locations. Export now?')) return;
        downloadJson(`grocery-gang-learning-${new Date().toISOString().slice(0, 10)}.json`, {
            version: 2,
            exportedAt: new Date().toISOString(),
            stores: API.getStores(),
            learnedTrips: API.getLearnedTrips(),
            aliases: API.getAliases()
        });
    };

    $('upload-learning').onclick = async () => {
        const { ready, storeCollection, learningCollection } = API.getFirebase();
        if (!LEARNING_CLOUD || !ready) return;
        if (!confirm('Upload locally saved learning trips and store calibrations to Firebase?')) return;
        const button = $('upload-learning');
        button.disabled = true;
        try {
            for (const store of API.getStores()) {
                const ref = storeCollection.doc(store.id);
                if (!(await ref.get()).exists) await ref.set(store);
            }
            for (const trip of [...API.getLearnedTrips()]) {
                const ref = learningCollection.doc(trip.id);
                if (!(await ref.get()).exists) await ref.set(trip);
            }
            toast('Local learning trips uploaded.');
        } catch (err) {
            console.error(err);
            toast('Upload failed. Check Firestore rules or connection.');
        } finally {
            button.disabled = false;
        }
    };

    $('admin-import-learning-btn').onclick = () => $('admin-import-learning-file').click();
    $('admin-import-learning-file').onchange = async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const ld = parsed.learningData || parsed;
            if (!Array.isArray(ld.stores) && !Array.isArray(ld.learnedTrips)) {
                toast('File does not contain Grocery Gang learning data.');
                return;
            }
            const sCount = ld.stores?.length || 0;
            const tCount = ld.learnedTrips?.length || 0;
            if (!confirm(`Merge ${sCount} store(s) and ${tCount} learning trip(s) into this device? Firestore is not modified.`)) return;
            applyLearningPayload(ld, true);
            toast('Learning data merged!');
            renderAdmin();
        } catch (err) {
            console.error(err);
            toast('Could not read JSON file.');
        }
    };

    $('admin-restore-file-btn').onclick = () => $('admin-restore-file').click();
    $('admin-restore-file').onchange = async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const listData = parsed.listData || (Array.isArray(parsed.items) ? parsed : null);
            if (!listData) {
                toast('File is not a valid Grocery Gang backup.');
                return;
            }
            await restoreFromSnapshot({
                reason: `Imported file (${file.name})`,
                createdAt: Date.parse(parsed.exportedAt) || Date.now(),
                listData,
                learningData: parsed.learningData || null
            });
        } catch (err) {
            console.error(err);
            toast('Could not parse backup JSON.');
        }
    };

    $('admin-force-sync').onclick = async () => {
        toast('Forcing sync…');
        const ok = await API.flushPendingOps();
        renderSyncQueue();
        if (ok) toast('Sync complete!');
    };

    $('admin-clear-queue').onclick = () => {
        if (!confirm('Discard all unsynced local changes in the offline queue and reload from Firebase?')) return;
        API.clearPendingOps();
        toast('Offline queue cleared.');
    };

    /* =======================================================
       2. STORES, PRODUCT ALIASES, BAD-SAMPLE SWEEPER & TRIPS
       ======================================================= */

    function renderStoresManager() {
        const list = $('admin-stores-list');
        list.replaceChildren();
        const activeId = API.getStoreId();
        const learned = API.getLearnedTrips();

        for (const store of API.getStores()) {
            const isActive = store.id === activeId;
            const calCount = Object.keys(store.calibration || {}).length;
            const tripCount = learned.filter(t => t.storeId === store.id).length;

            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');
            const title = el('div', 'admin-row-title', store.name);
            if (isActive) title.appendChild(el('span', 'badge', 'Active'));
            main.append(
                title,
                el('div', 'admin-row-sub', `${tripCount} learned trip(s) · ${calCount}/6 corners · Dir: ${store.direction || 'auto'}`)
            );

            const actions = el('div', 'admin-row-actions');
            if (!isActive) {
                actions.appendChild(btn('Select', () => {
                    if (API.selectStoreById(store.id)) renderAdmin();
                }, 'small-button find'));
            }
            actions.appendChild(btn('Rename', async () => {
                const name = prompt('Rename store:', store.name)?.trim();
                if (name) {
                    await API.updateStore(s => ({ ...s, name }), store.id);
                    renderAdmin();
                }
            }, 'small-button'));

            if (API.getStores().length > 1) {
                actions.appendChild(btn('Delete', async () => {
                    if (!confirm(`Delete "${store.name}" and its ${tripCount} learned map trip(s)? Your regular trip history stays intact.`)) return;
                    await createSnapshot(`Before deleting store "${store.name}"`);
                    await API.deleteStoreById(store.id);
                    renderAdmin();
                }, 'small-button danger'));
            }

            row.append(main, actions);
            list.appendChild(row);
        }
    }

    $('admin-add-store-btn').onclick = () => {
        const name = prompt('New store name:')?.trim();
        if (name && API.addStoreByName(name)) {
            toast(`Added ${name}.`);
            renderAdmin();
        }
    };

    $('admin-jump-calibrate').onclick = () => {
        API.switchView('map');
        const panel = $('calibration-panel');
        if (panel) {
            panel.open = true;
            panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    };

    const COORD_KEYS = ['backLeft', 'backRight', 'frontLeft', 'frontRight', 'entrance', 'checkout'];
    let lastCoordStoreId = null;

    function parseCoordInput(raw) {
        const text = String(raw || '').trim();
        if (!text) return { empty: true };
        const cleaned = text.replace(/[()]/g, '').replace(/(lat|lng|lon)\s*[:=]/gi, ' ').trim();
        const parts = cleaned.split(/[\s,]+/).filter(Boolean);
        if (parts.length !== 2) return { error: 'Enter two numbers as: lat, lng' };
        const lat = Number(parts[0]);
        const lng = Number(parts[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { error: 'Invalid number format' };
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return { error: 'Lat must be ±90, Lng ±180' };
        return { lat, lng };
    }

    function readCoordForm() {
        const parsed = {};
        const errors = [];
        for (const key of COORD_KEYS) {
            const input = $('admin-coord-' + key);
            if (!input) continue;
            const res = parseCoordInput(input.value);
            if (res.error) errors.push(`${API.POINTS[key]}: ${res.error}`);
            else if (!res.empty) parsed[key] = res;
        }
        return { parsed, errors };
    }

    function updateCoordPreview() {
        const previewEl = $('admin-coord-preview');
        if (!previewEl) return;
        const { parsed, errors } = readCoordForm();

        if (errors.length) {
            previewEl.textContent = '⚠ ' + errors[0];
            previewEl.className = 'muted error';
            return;
        }

        const cornerCount = ['frontLeft', 'frontRight', 'backLeft', 'backRight'].filter(k => parsed[k]).length;
        if (cornerCount < 4) {
            previewEl.textContent = `${cornerCount} of 4 corners entered. Enter all 4 corners to preview store dimensions.`;
            previewEl.className = 'muted';
            return;
        }

        const geom = API.computeStoreGeometry(parsed);
        if (!geom) {
            previewEl.textContent = 'Unable to calculate store geometry.';
            previewEl.className = 'muted error';
            return;
        }

        const dims = `${Math.round(geom.width)}m × ${Math.round(geom.depth)}m (front ${Math.round(geom.front)}m, back ${Math.round(geom.back)}m)`;
        if (geom.valid) {
            previewEl.textContent = `✓ Valid store box: ${dims}`;
            previewEl.className = 'muted good';
        } else if (geom.det <= 0) {
            previewEl.textContent = `⚠ Orientation flipped (${dims}) — Left and Right corners look swapped.`;
            previewEl.className = 'muted error';
        } else if (geom.width < 12 || geom.depth < 12) {
            previewEl.textContent = `⚠ Box looks too small (${dims}) — verify coordinates.`;
            previewEl.className = 'muted error';
        } else {
            previewEl.textContent = `⚠ Corner shape looks skewed (${dims}) — double-check opposite walls.`;
            previewEl.className = 'muted error';
        }
    }

    function renderManualCoordinates(force = false) {
        const store = API.currentStore();
        const nameEl = $('admin-cal-store-name');
        if (nameEl) nameEl.textContent = store.name;

        const hasPreset = Boolean(CONFIG.storeCalibrations?.[store.id]);
        const presetBtn = $('admin-load-preset-coords');
        if (presetBtn) presetBtn.classList.toggle('hidden', !hasPreset);

        const typingInCoords = document.activeElement?.classList?.contains('coord-input');
        if (!force && typingInCoords && lastCoordStoreId === store.id) return;

        lastCoordStoreId = store.id;
        const cal = store.calibration || {};
        for (const key of COORD_KEYS) {
            const input = $('admin-coord-' + key);
            if (!input) continue;
            const pt = cal[key];
            input.value = (pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lng))
                ? `${pt.lat.toFixed(7)}, ${pt.lng.toFixed(7)}`
                : '';
        }
        updateCoordPreview();
    }

    for (const key of COORD_KEYS) {
        const input = $('admin-coord-' + key);
        if (input) input.oninput = updateCoordPreview;
    }

    $('admin-save-coords').onclick = async () => {
        const { parsed, errors } = readCoordForm();
        if (errors.length) {
            toast(errors[0]);
            return;
        }

        const geom = API.computeStoreGeometry(parsed);
        if (geom && !geom.valid) {
            if (!confirm('Warning: these four corners fail the store geometry check (flipped or skewed). Save anyway?')) return;
        }

        const store = API.currentStore();
        await API.updateStore(s => {
            const nextCal = {};
            for (const key of COORD_KEYS) {
                if (parsed[key]) {
                    nextCal[key] = API.makeManualCalibrationPoint(parsed[key].lat, parsed[key].lng, 'manual');
                }
            }
            const version = CONFIG.storeCalibrations?.[s.id]?.version;
            return {
                ...s,
                calibration: nextCal,
                ...(version ? { appliedCalibrationVersion: String(version) } : {})
            };
        }, store.id);

        API.resetMap();
        renderManualCoordinates(true);
        toast(geom?.valid
            ? `Saved ${store.name} (${Math.round(geom.width)}m × ${Math.round(geom.depth)}m)!`
            : `Saved coordinates for ${store.name}.`);
    };

    $('admin-load-preset-coords').onclick = async () => {
        const store = API.currentStore();
        const preset = CONFIG.storeCalibrations?.[store.id];
        if (!preset) return;
        if (!confirm(`Reset "${store.name}" coordinates to the hardcoded preset from index.html?`)) return;

        await API.updateStore(s => {
            const nextCal = {};
            for (const key of COORD_KEYS) {
                const pt = preset[key];
                if (pt && Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lng))) {
                    nextCal[key] = API.makeManualCalibrationPoint(Number(pt.lat), Number(pt.lng), 'preset');
                }
            }
            return {
                ...s,
                calibration: nextCal,
                appliedCalibrationVersion: String(preset.version || '1')
            };
        }, store.id);

        API.resetMap();
        renderManualCoordinates(true);
        toast(`Loaded hardcoded coordinates for ${store.name}.`);
    };

    $('admin-copy-coords-config').onclick = async () => {
        const { parsed, errors } = readCoordForm();
        if (errors.length) {
            toast(errors[0]);
            return;
        }
        const store = API.currentStore();
        const lines = [
            `"${store.id}": {`,
            `    version: "${new Date().toISOString().slice(0, 10)}",`
        ];
        const ordered = ['frontLeft', 'frontRight', 'backLeft', 'backRight', 'entrance', 'checkout'].filter(k => parsed[k]);
        ordered.forEach((key, idx) => {
            const comma = idx < ordered.length - 1 ? ',' : '';
            lines.push(`    ${key}: { lat: ${parsed[key].lat}, lng: ${parsed[key].lng} }${comma}`);
        });
        lines.push('}');
        const snippet = lines.join('
');

        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(snippet);
                toast('Copied storeCalibrations snippet!');
                return;
            }
        } catch {}
        prompt('Copy this into storeCalibrations in index.html:', snippet);
    };

    function renderAliasesManager() {
        const datalist = $('admin-product-datalist');
        datalist.replaceChildren();
        const names = new Set();
        for (const p of API.getModel().values()) names.add(p.key);
        for (const t of API.getLearnedTrips()) {
            for (const ev of (t.events || [])) {
                if (ev.name) names.add(rawNormalize(ev.name));
            }
        }
        [...names].sort().forEach(n => {
            const opt = document.createElement('option');
            opt.value = n;
            datalist.appendChild(opt);
        });

        const container = $('admin-aliases-list');
        container.replaceChildren();
        const entries = Object.entries(API.getAliases());
        if (!entries.length) {
            container.appendChild(el('div', 'muted', 'No custom product aliases yet.'));
            return;
        }

        for (const [fromKey, toKey] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');
            main.appendChild(el('div', 'admin-row-title', `${fromKey}  →  ${toKey}`));
            const actions = el('div', 'admin-row-actions');
            actions.appendChild(btn('Remove', () => {
                const next = { ...API.getAliases() };
                delete next[fromKey];
                API.setAliases(next);
                toast(`Removed alias "${fromKey}".`);
                renderAdmin();
            }, 'small-button danger'));
            row.append(main, actions);
            container.appendChild(row);
        }
    }

    $('admin-add-alias-btn').onclick = () => {
        const fromInput = $('admin-alias-from');
        const toInput = $('admin-alias-to');
        const fromKey = rawNormalize(fromInput.value);
        const toKey = normalize(toInput.value);

        if (!fromKey || !toKey) {
            toast('Enter both a source product and target product.');
            return;
        }
        if (fromKey === toKey) {
            toast('Both names already resolve to the same product.');
            return;
        }

        // Save persistent alias
        const nextAliases = { ...API.getAliases(), [fromKey]: toKey };
        API.setAliases(nextAliases);

        // Retroactively rewrite matching keys in stored learningTrips
        const updatedTrips = API.getLearnedTrips().map(trip => ({
            ...trip,
            events: (trip.events || []).map(ev => {
                const rawK = rawNormalize(ev.key || ev.name);
                return rawK === fromKey ? { ...ev, key: toKey } : ev;
            })
        }));
        API.setLearnedTrips(updatedTrips);

        fromInput.value = '';
        toInput.value = '';
        toast(`Merged "${fromKey}" → "${toKey}".`);
        renderAdmin();
    };

    function renderBadSampleSweeper() {
        const container = $('admin-sweeper-list');
        container.replaceChildren();

        const located = [...API.getModel().values()]
            .filter(p => p.location)
            .sort((a, b) => (b.location.spread || 0) - (a.location.spread || 0));

        if (!located.length) {
            container.appendChild(el('div', 'muted', 'No GPS-located products yet for the active store.'));
            return;
        }

        const activeStoreId = API.getStoreId();
        for (const p of located.slice(0, 25)) {
            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');
            main.append(
                el('div', 'admin-row-title', p.name),
                el('div', 'admin-row-sub',
                    `${p.location.confidence} · ${p.location.count} reading(s) · ${Math.round(p.location.spread)}m spread · ±${Math.round(p.location.accuracy)}m GPS`
                )
            );
            const actions = el('div', 'admin-row-actions');
            actions.appendChild(btn('Clear GPS', () => {
                if (!confirm(`Clear all GPS coordinates for "${p.name}" at ${API.currentStore().name}? Its route order stays intact.`)) return;
                const updated = API.getLearnedTrips().map(trip => {
                    if (trip.storeId !== activeStoreId) return trip;
                    return {
                        ...trip,
                        events: (trip.events || []).map(ev =>
                            normalize(ev.key || ev.name) === p.key ? { ...ev, location: null } : ev
                        )
                    };
                });
                API.setLearnedTrips(updated);
                toast(`Cleared GPS readings for ${p.name}.`);
                renderAdmin();
            }, 'small-button danger'));
            row.append(main, actions);
            container.appendChild(row);
        }
    }

    function renderLearningTripsAdmin() {
        const trips = API.getLearnedTrips();
        const stores = API.getStores();
        const obs = trips.reduce((s, t) => s + (t.events?.length || 0), 0);

        $('admin-learning-count').textContent = String(trips.length);
        $('learning-data-summary').textContent =
            `${trips.length} learning trip(s) · ${obs} checkoff observations · ${stores.length} store(s). ` +
            (LEARNING_CLOUD ? 'Shared Firebase learning enabled.' : 'Stored locally on this device.');

        $('upload-learning').classList.toggle('hidden', !LEARNING_CLOUD);

        const list = $('learning-history');
        list.replaceChildren();
        if (!trips.length) {
            list.appendChild(el('div', 'muted', 'No learning trips recorded yet.'));
            return;
        }

        [...trips].sort((a, b) => b.finishedAt - a.finishedAt).forEach(trip => {
            const row = el('div', 'admin-row');
            const storeName = stores.find(s => s.id === trip.storeId)?.name || 'Store';
            const gpsCount = (trip.events || []).filter(e => e.location).length;
            const main = el('div', 'admin-row-main');
            main.append(
                el('div', 'admin-row-title', `${storeName} · ${dateLabel(trip.finishedAt)}`),
                el('div', 'admin-row-sub', `${trip.events?.length || 0} items (${gpsCount} with GPS)`)
            );
            const actions = el('div', 'admin-row-actions');
            actions.appendChild(btn('Remove', () => API.removeLearningTrip(trip.id), 'small-button danger'));
            row.append(main, actions);
            list.appendChild(row);
        });
    }

    /* =======================================================
       3. CATEGORIES, BULK LIST & TRIP HISTORY MAINTENANCE
       ======================================================= */

    $('admin-uncheck-all').onclick = async () => {
        const checked = API.getState().items.filter(i => i.completed).length;
        if (!checked) { toast('No items are currently checked off.'); return; }
        if (!confirm(`Uncheck all ${checked} completed item(s) on your active list?`)) return;
        await createSnapshot('Before unchecking all items');
        await API.queueOp({ type: 'uncheckAll' });
        toast(`Unchecked ${checked} item(s).`);
    };

    $('admin-clear-completed').onclick = async () => {
        const checked = API.getState().items.filter(i => i.completed).length;
        if (!checked) { toast('No completed items to clear.'); return; }
        if (!confirm(`Remove ${checked} completed item(s) WITHOUT logging a trip to History?`)) return;
        await createSnapshot('Before clearing completed items');
        await API.queueOp({ type: 'clearCompleted' });
        toast(`Cleared ${checked} completed item(s).`);
    };

    $('admin-reset-order').onclick = async () => {
        if (!API.getState().categoryOrder.length) { toast('Category order is already default.'); return; }
        if (!confirm('Reset custom drag-and-drop category order back to default?')) return;
        await createSnapshot('Before resetting category order');
        await API.queueOp({ type: 'resetOrder' });
        toast('Category order reset.');
    };

    function renderOverridesManager() {
        const overrides = API.getState().categoryOverrides || {};
        const entries = Object.entries(overrides).sort((a, b) => a[0].localeCompare(b[0]));
        $('admin-overrides-count').textContent = String(entries.length);
        $('admin-reset-all-overrides').disabled = !entries.length;

        const q = ($('admin-override-search').value || '').trim().toLowerCase();
        const filtered = q ? entries.filter(([k, v]) => k.includes(q) || String(v).toLowerCase().includes(q)) : entries;

        const list = $('admin-overrides-list');
        list.replaceChildren();
        if (!filtered.length) {
            list.appendChild(el('div', 'muted', entries.length ? 'No overrides match your filter.' : 'No custom category overrides saved.'));
            return;
        }

        for (const [key, catId] of filtered) {
            const cat = catId === 'other'
                ? OTHER
                : (CATEGORIES.find(c => c.id === catId || c.label === catId) || { label: catId });
            const autoCat = categoryFor(key, {});

            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');
            main.append(
                el('div', 'admin-row-title', key),
                el('div', 'admin-row-sub', `Assigned: ${cat.label} (auto would be: ${autoCat.label})`)
            );
            const actions = el('div', 'admin-row-actions');
            actions.appendChild(btn('Reset to Auto', () => {
                API.queueOp({ type: 'override', key, categoryId: null });
                toast(`Reset "${key}" to auto.`);
            }, 'small-button'));
            row.append(main, actions);
            list.appendChild(row);
        }
    }

    $('admin-override-search').oninput = renderOverridesManager;

    $('admin-reset-all-overrides').onclick = async () => {
        const count = Object.keys(API.getState().categoryOverrides || {}).length;
        if (!count) return;
        if (!confirm(`Reset all ${count} custom category override(s) back to automatic sorting?`)) return;
        await createSnapshot('Before resetting all category overrides');
        await API.queueOp({ type: 'resetAllOverrides' });
        toast('All category overrides reset.');
    };

    function renderTripsManager() {
        const trips = [...API.getState().trips].sort((a, b) => new Date(b.date) - new Date(a.date));
        const q = ($('admin-trip-search').value || '').trim().toLowerCase();
        const filtered = q
            ? trips.filter(t =>
                dateLabel(t.date).toLowerCase().includes(q) ||
                (t.storeName || '').toLowerCase().includes(q) ||
                (t.items || []).some(i => (i.name || '').toLowerCase().includes(q))
            )
            : trips;

        const list = $('admin-trips-list');
        list.replaceChildren();
        if (!filtered.length) {
            list.appendChild(el('div', 'muted', trips.length ? 'No trips match your search.' : 'No completed trips in history.'));
            return;
        }

        const shown = filtered.slice(0, 30);
        for (const trip of shown) {
            const row = el('div', 'admin-row');
            const main = el('div', 'admin-row-main');
            const storeLabel = trip.storeName ? ` · ${trip.storeName}` : '';
            const preview = (trip.items || []).slice(0, 4).map(i => i.name).join(', ');
            const more = (trip.items?.length || 0) > 4 ? ` +${trip.items.length - 4} more` : '';

            main.append(
                el('div', 'admin-row-title', `${dateLabel(trip.date)} ${timeLabel(trip.date)}${storeLabel} (${trip.items?.length || 0})`),
                el('div', 'admin-row-sub', preview + more)
            );

            const actions = el('div', 'admin-row-actions');
            actions.append(
                btn('Edit', async () => {
                    const newStore = prompt('Store name (leave blank to clear):', trip.storeName || '');
                    if (newStore === null) return;
                    const isoDate = new Date(trip.date).toISOString().slice(0, 10);
                    const newDateStr = prompt('Trip date (YYYY-MM-DD):', isoDate);
                    if (newDateStr === null) return;
                    let updatedDate = trip.date;
                    if (newDateStr.trim() && newDateStr.trim() !== isoDate) {
                        const parsed = new Date(newDateStr.trim() + 'T12:00:00');
                        if (isNaN(parsed.getTime())) {
                            toast('Invalid date format. Use YYYY-MM-DD.');
                            return;
                        }
                        updatedDate = parsed.toISOString();
                    }
                    await createSnapshot(`Before editing trip (${dateLabel(trip.date)})`);
                    await API.queueOp({
                        type: 'editTrip',
                        tripId: trip.id,
                        storeName: newStore.trim() || null,
                        date: updatedDate
                    });
                    toast('Trip updated (safety snapshot saved).');
                }, 'small-button'),
                btn('Delete', async () => {
                    if (!confirm(`Delete trip from ${dateLabel(trip.date)} (${trip.items?.length || 0} items)? A restore point will be saved first.`)) return;
                    await createSnapshot(`Before deleting trip (${dateLabel(trip.date)})`);
                    await API.queueOp({ type: 'deleteTrip', tripId: trip.id });
                    toast('Trip deleted (safety snapshot saved).');
                }, 'small-button danger')
            );

            row.append(main, actions);
            list.appendChild(row);
        }

        if (filtered.length > shown.length) {
            list.appendChild(el('div', 'muted', `Showing ${shown.length} of ${filtered.length} trips — use search to filter older trips.`));
        }
    }

    $('admin-trip-search').oninput = renderTripsManager;

    $('admin-prune-trips').onclick = async () => {
        const trips = [...API.getState().trips].sort((a, b) => new Date(b.date) - new Date(a.date));
        if (trips.length <= 10) {
            toast(`You only have ${trips.length} trip(s) — no pruning needed.`);
            return;
        }
        const raw = prompt(
            `You have ${trips.length} trips in Firestore.\nHow many of your MOST RECENT trips do you want to keep? (Older trips will be archived in a backup first.)`,
            String(Math.min(50, Math.floor(trips.length / 2)))
        );
        if (raw === null) return;
        const keep = parseInt(raw, 10);
        if (isNaN(keep) || keep < 1 || keep >= trips.length) {
            toast(`Enter a number between 1 and ${trips.length - 1}.`);
            return;
        }
        const toRemove = trips.slice(keep);
        if (!confirm(`Remove ${toRemove.length} oldest trip(s) and keep the ${keep} most recent? A safety snapshot + JSON backup will be saved first.`)) return;

        await createSnapshot(`Before pruning ${toRemove.length} old trips`, { downloadFile: true });
        await API.queueOp({ type: 'pruneTrips', removeIds: toRemove.map(t => t.id) });
        toast(`Pruned ${toRemove.length} old trip(s). Backup saved!`);
    };

    /* =======================================================
       4. NOTIFICATIONS, LIVE GPS TELEMETRY & TUNING SLIDERS
       ======================================================= */

    $('admin-mute-ntfy').onchange = e => {
        save(PREFIX + 'muteNtfy', e.target.checked);
        API.renderShoppingStatus();
        toast(e.target.checked ? 'Push notifications muted on this device.' : 'Push notifications unmuted.');
    };

    $('admin-test-ntfy').onclick = async () => {
        const ok = await notify('Grocery Gang test ping 🔔 (from Admin)', true);
        toast(ok ? 'Test notification sent!' : 'Could not send notification — check ntfy URL.');
    };

    let gpsTestWatch = null;
    let gpsTestLast = null;
    let gpsTestTimer = null;

    function updateTelemetryDisplay(errorMsg = '') {
        const box = $('admin-gps-readout');
        if (errorMsg) {
            box.textContent = 'GPS Error: ' + errorMsg;
            return;
        }
        if (!gpsTestLast) {
            box.textContent = gpsTestWatch !== null
                ? 'Listening for GPS fix…'
                : 'Idle — tap Start Live GPS Test to inspect raw coordinates and indoor accuracy.';
            return;
        }
        const settings = API.getSettings();
        const ageSec = ((Date.now() - gpsTestLast.timestamp) / 1000).toFixed(1);
        const passesAcc = gpsTestLast.accuracy <= settings.maxAccuracy;
        const geom = API.getGeometry();
        let boundaryText = 'Store not calibrated (all points accepted)';
        if (geom?.valid) {
            const out = geom.outsideDistance(gpsTestLast);
            boundaryText = out <= 0 ? 'Inside calibrated store box ✓' : `${out.toFixed(1)}m outside store box`;
        }

        box.textContent =
            `Lat / Lng:  ${gpsTestLast.lat.toFixed(6)}, ${gpsTestLast.lng.toFixed(6)}\n` +
            `Accuracy:   ±${gpsTestLast.accuracy.toFixed(1)}m  (${passesAcc ? 'PASS ✓' : `REJECTED > ${settings.maxAccuracy}m`})\n` +
            `Age:        ${ageSec}s  (limit ${Math.round(settings.maxPositionAge / 1000)}s)\n` +
            `Boundary:   ${boundaryText}`;
    }

    function stopGpsTest() {
        if (gpsTestWatch !== null && navigator.geolocation) {
            navigator.geolocation.clearWatch(gpsTestWatch);
        }
        clearInterval(gpsTestTimer);
        gpsTestWatch = null;
        gpsTestTimer = null;
        gpsTestLast = null;
        const toggleBtn = $('admin-gps-test-toggle');
        if (toggleBtn) {
            toggleBtn.textContent = '📡 Start Live GPS Test';
            toggleBtn.className = 'btn secondary full';
        }
        updateTelemetryDisplay();
    }

    function startGpsTest() {
        if (!navigator.geolocation) {
            toast('Geolocation is not supported on this browser.');
            return;
        }
        if (gpsTestWatch !== null) return;
        const toggleBtn = $('admin-gps-test-toggle');
        toggleBtn.textContent = '⏹ Stop Live GPS Test';
        toggleBtn.className = 'btn warning full';
        gpsTestLast = null;
        updateTelemetryDisplay();

        gpsTestWatch = navigator.geolocation.watchPosition(
            pos => {
                gpsTestLast = {
                    lat: pos.coords.latitude,
                    lng: pos.coords.longitude,
                    accuracy: pos.coords.accuracy,
                    timestamp: pos.timestamp || Date.now()
                };
                updateTelemetryDisplay();
            },
            err => updateTelemetryDisplay(err.message || `Code ${err.code}`),
            { enableHighAccuracy: true, maximumAge: 0, timeout: 25000 }
        );
        gpsTestTimer = setInterval(() => {
            if (gpsTestLast) updateTelemetryDisplay();
        }, 1000);
    }

    $('admin-gps-test-toggle').onclick = () => (gpsTestWatch !== null ? stopGpsTest() : startGpsTest());

    const TUNING_CONTROLS = [
        { key: 'maxAccuracy', scale: 1, unit: 'm' },
        { key: 'nearbyMeters', scale: 1, unit: 'm' },
        { key: 'maxPositionAge', scale: 1000, unit: 's' },
        { key: 'calibrationMaxAccuracy', scale: 1, unit: 'm' },
        { key: 'calibrationMaxDuration', scale: 1000, unit: 's' }
    ];

    function renderTuningSliders() {
        const settings = API.getSettings();
        for (const ctrl of TUNING_CONTROLS) {
            const input = $('tune-' + ctrl.key);
            const valEl = $('tune-' + ctrl.key + '-val');
            if (!input || !valEl) continue;
            const displayVal = Math.round(settings[ctrl.key] / ctrl.scale);
            input.value = String(displayVal);
            valEl.textContent = displayVal + ctrl.unit;
        }
    }

    for (const ctrl of TUNING_CONTROLS) {
        const input = $('tune-' + ctrl.key);
        if (!input) continue;
        input.oninput = () => {
            const num = Number(input.value);
            $('tune-' + ctrl.key + '-val').textContent = num + ctrl.unit;
            API.updateTuning({ [ctrl.key]: num * ctrl.scale });
            if (gpsTestLast) updateTelemetryDisplay();
        };
    }

    $('admin-reset-tuning').onclick = () => {
        API.resetTuning();
        renderTuningSliders();
        toast('GPS tuning reset to defaults.');
    };

    /* =======================================================
       MAIN ADMIN RENDER & EVENT HOOKS
       ======================================================= */

    function renderAdmin() {
        $('admin-auto-download-toggle').checked = autoDownloadEnabled();
        $('admin-mute-ntfy').checked = read(PREFIX + 'muteNtfy', false) === true;

        renderDocSizeMeter();
        renderSyncQueue();
        renderStoresManager();
        renderManualCoordinates(false);
        renderAliasesManager();
        renderBadSampleSweeper();
        renderLearningTripsAdmin();
        renderOverridesManager();
        renderTripsManager();
        renderTuningSliders();
    }

    API.onAdminEvent(event => {
        if (event === 'enterAdmin') {
            renderAdmin();
            renderManualCoordinates(true);
            refreshSnapshotsList(false);
        } else if (event === 'leaveAdmin') {
            stopGpsTest();
        } else if (event === 'render') {
            renderAdmin();
        } else if (event === 'queue') {
            renderSyncQueue();
        } else if (event === 'tripCompleted') {
            maybeAutoCheckpoint();
        } else if (event === 'firebaseReady') {
            if (!$('admin-view').classList.contains('hidden')) {
                refreshSnapshotsList(false);
            }
        }
    });
})();