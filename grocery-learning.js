/* ===========================================================
   GROCERY GANG 2.0
   v1-Compatible Schema + Offline-First Sync + Dynamic GPS Map
   Exposes window.GroceryGangAPI for grocery-admin.js
   =========================================================== */

(() => {
    'use strict';

    const CONFIG = window.GROCERY_CONFIG;

    const DEFAULT_SETTINGS = {
        maxAccuracy: 50,
        maxPositionAge: 45000,
        nearbyMeters: 18,
        maxSessionHours: 3,

        locationHalfLifeDays: 90,
        maxLocationSamples: 40,
        learningTripLimit: 150,

        relationshipSeconds: 90,
        relationshipSteps: 4,
        outlierMeters: 18,

        calibrationTargetSamples: 5,
        calibrationMinimumSamples: 1,
        calibrationMinDuration: 5000,
        calibrationMaxDuration: 15000,
        calibrationMaxAccuracy: 50,
        calibrationHistoryLimit: 10,

        boundaryGraceMeters: 6,
        boundaryRejectMeters: 18
    };

    const DAY = 86400000;
    const RAD = Math.PI / 180;
    const PREFIX = 'groceryGangV2:';
    const $ = id => document.getElementById(id);

    const LEARNING_CLOUD = Boolean(CONFIG.firebaseLearningSync);

    /* =======================================================
       HELPERS
       ======================================================= */

    function uid() {
        if (window.crypto?.randomUUID) return crypto.randomUUID();
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    function read(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch (err) {
            console.warn('Storage read failed:', err);
            return fallback;
        }
    }

    let storageWarned = false;
    function save(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (err) {
            console.error('Storage write failed:', err);
            if (!storageWarned) {
                storageWarned = true;
                toast('Local storage is full; some data may not save locally.');
            }
            return false;
        }
    }

    const SETTINGS = { ...DEFAULT_SETTINGS, ...(read(PREFIX + 'tuning', {}) || {}) };

    let aliases = read(PREFIX + 'aliases', {});
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) aliases = {};

    function el(tag, className = '', text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function btn(text, handler, className = 'btn secondary') {
        const node = el('button', className, text);
        node.type = 'button';
        node.onclick = handler;
        return node;
    }

    function stat(value, label) {
        const node = el('div', 'stat');
        node.append(el('strong', '', String(value)), el('span', '', label));
        return node;
    }

    let toastTimer;
    function toast(message) {
        const node = $('toast');
        clearTimeout(toastTimer);
        node.textContent = message;
        node.classList.add('show');
        toastTimer = setTimeout(() => node.classList.remove('show'), 2800);
    }

    function report(message = '', error = false, showRetry = false) {
        const bar = $('connection-bar');
        const status = $('connection-status');
        const retry = $('retry-sync-btn');
        status.textContent = message;
        status.classList.toggle('error', error);
        retry.classList.toggle('hidden', !showRetry);
        bar.classList.toggle('hidden', !message);
    }

    function isNtfyMuted() {
        return read(PREFIX + 'muteNtfy', false) === true;
    }

    function notify(message, force = false) {
        if (!force && isNtfyMuted()) return Promise.resolve(false);
        const url = CONFIG.ntfyUrl;
        if (!url || url.includes('your-topic-name')) return Promise.resolve(false);
        return fetch(url, { method: 'POST', body: message })
            .then(res => res.ok)
            .catch(() => false);
    }

    function median(values) {
        if (!values.length) return 0;
        const sorted = [...values].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    function clamp(n, min, max) {
        return Math.max(min, Math.min(max, n));
    }

    function cleanName(name) {
        return String(name || '').replace(/\s*\([^)]*\)/g, '').trim().toLowerCase();
    }

    function rawNormalize(name) {
        const base = String(name || '')
            .toLowerCase()
            .replace(/\s*\([^)]*\)/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/\bblueberry\b/g, 'blueberries')
            .replace(/\bstrawberry\b/g, 'strawberries')
            .replace(/\braspberry\b/g, 'raspberries')
            .replace(/\bblackberry\b/g, 'blackberries')
            .replace(/\btomato\b/g, 'tomatoes')
            .replace(/\bpotato\b/g, 'potatoes')
            .replace(/\bbanana\b/g, 'bananas')
            .replace(/\bavocado\b/g, 'avocados');

        return base.split(' ').map(word => {
            if (word.length > 4 && word.endsWith('s') && !/(ss|us|is|ies|oes)$/.test(word)) {
                return word.slice(0, -1);
            }
            return word;
        }).join(' ');
    }

    function normalize(name) {
        let key = rawNormalize(name);
        const seen = new Set();
        while (aliases[key] && !seen.has(key)) {
            seen.add(key);
            key = aliases[key];
        }
        return key;
    }

    function dateLabel(ts) {
        return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    }

    function timeLabel(ts) {
        return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }

    function downloadJson(filename, payload) {
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = el('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    const deviceId = read(PREFIX + 'deviceId', null) || uid();
    save(PREFIX + 'deviceId', deviceId);

    /* =======================================================
       CATEGORIES (Exact v1 IDs Preserved)
       ======================================================= */

    const CATEGORIES = [
        { id: 'milk', label: 'Milk', color: '#00bcd4', keywords: ['milk', 'soy milk', 'almond milk', 'oat milk', 'chocolate milk', 'lactose free milk', 'evaporated milk', 'condensed milk'] },
        { id: 'cream_cheese', label: 'Cream Cheese', color: '#4dd0e1', keywords: ['cream cheese', 'neufchatel'] },
        { id: 'eggs_cheese', label: 'Eggs & Cheese', color: '#d6a700', keywords: ['egg', 'eggs', 'cheddar', 'mozzarella', 'swiss', 'american cheese', 'cheese slice', 'cheese slices', 'shredded cheese', 'cheese block', 'cheese stick', 'string cheese', 'colby jack', 'pepper jack', 'monterey jack', 'muenster'] },
        { id: 'frozen_waffles_pbj', label: 'Frozen Waffles + PBJ', color: '#8d6e63', keywords: ['frozen waffle', 'frozen waffles', 'waffle', 'waffles', 'pancake', 'pancake mix', 'french toast', 'peanut butter', 'jam', 'jelly', 'nutella', 'fluff', 'marshmallow fluff', 'honey', 'syrup', 'maple syrup', 'pb&j', 'pbj'] },
        { id: 'frozen_foods', label: 'Frozen Foods', color: '#429bdc', keywords: ['frozen entree', 'frozen entrée', 'frozen pot pie', 'frozen mac', 'frozen lasagna', 'frozen comfort food', 'frozen meal', 'frozen dinner', 'frozen tv dinner', 'frozen fish stick', 'frozen corndog', 'frozen corn dog', 'frozen snack'] },
        { id: 'frozen_veggie', label: 'Frozen Veggies', color: '#43a047', keywords: ['frozen vegetable', 'frozen vegetables', 'frozen veggie', 'frozen vegetarian', 'frozen broccoli', 'frozen spinach', 'frozen mixed vegetable', 'frozen peas', 'frozen corn', 'veggie burger', 'veggie patty', 'veggie nugget', 'meatless', 'plant based frozen'] },
        { id: 'frozen_pizza', label: 'Frozen Pizza', color: '#e53935', keywords: ['frozen pizza', 'pizza rolls', 'pizza bites', 'pizza bagel', 'pocket pizza', 'microwave pizza'] },
        { id: 'hair_body', label: 'Hair/Body', color: '#8d6e63', keywords: ['shampoo', 'conditioner', 'soap', 'body wash', 'lotion', 'deodorant', 'hair', 'body', 'shampoos'] },
        { id: 'stinky', label: 'Stinky', color: '#999999', keywords: ['cheese', 'olives', 'pickles', 'fermented', 'stinky', 'smelly'] },
        { id: 'baby_food', label: 'Baby Food', color: '#45a7cf', keywords: ['baby food', 'baby', 'infant', 'formula', 'baby wipes', 'diapers', 'pacifier', 'yogurt pouch', 'yogurt pouches', 'drinkable yogurt', 'yogurt tube', 'yogurt tubes', 'go-gurt', 'baby yogurt', 'kids yogurt'] },
        { id: 'frozen', label: 'Frozen', color: '#2196f3', keywords: ['frozen fruit', 'frozen fruits', 'frozen chicken nuggets', 'frozen fries', 'frozen burrito', 'frozen berry', 'frozen blueberries', 'frozen strawberries', 'frozen'] },
        { id: 'dessert', label: 'Dessert', color: '#e91e63', keywords: ['ice cream', 'popsicle', 'popsicles', 'frozen yogurt', 'sherbet', 'sorbet', 'gelato', 'frozen cake', 'frozen pie', 'ice cream cake', 'ice cream sandwich', 'ice cream bar', 'pudding', 'gelatin', 'jello'] },
        { id: 'bread', label: 'Bread', color: '#8d6e63', keywords: ['bread', 'tortilla', 'pita', 'naan', 'roll', 'bun', 'rye bread', 'wheat bread', 'white bread', 'pumpernickel', 'baguette', 'croissant', 'bagel', 'english muffin', 'ciabatta', 'focaccia', 'sourdough', 'loaf'] },
        { id: 'orange_juice', label: 'Orange Juice', color: '#ef8b00', keywords: ['orange juice', 'oj'] },
        { id: 'dental', label: 'Dental', color: '#3978b9', keywords: ['toothbrush', 'toothpaste', 'floss', 'mouthwash', 'dental', 'tooth'] },
        { id: 'tubby_yogurt', label: 'Tubby Yogurt', color: '#269ac9', keywords: ['yogurt', 'yogurt tub', 'yogurt tubs', 'greek yogurt', 'plain yogurt', 'vanilla yogurt', 'large yogurt'] },
        { id: 'bars', label: 'Bars', color: '#a1887f', keywords: ['granola bar', 'protein bar', 'breakfast bar', 'nutrigrain', 'nature valley', 'clif bar', 'kind bar', 'granola', 'bar'] },
        { id: 'wheaties', label: 'Wheaties', color: '#ee9200', keywords: ['wheaties', 'shredded wheat', 'wheat cereal', 'raisin bran', 'bran flakes', 'grape nuts', 'cream of wheat', 'oatmeal', 'cereal'] },
        { id: 'cheerios_foofy', label: 'Cheerios & Foofy', color: '#e57373', keywords: ['cheerios', 'fruit loops', 'froot loops', 'frosted flakes', 'cocoa puffs', 'cinnamon toast crunch', 'lucky charms', 'puff cereal', 'fruity cereal', 'sugar cereal', 'rice krispies', 'corn flakes'] },
        { id: 'meatz', label: 'MEATZ', color: '#d32f2f', keywords: ['chicken', 'beef', 'pork', 'steak', 'ground beef', 'ground turkey', 'bacon', 'sausage', 'ham', 'turkey', 'lamb', 'ribs', 'brisket', 'roast', 'meat', 'salmon', 'tuna', 'shrimp', 'fish', 'seafood', 'crab', 'lobster', 'scallops', 'tilapia', 'cod', 'catfish', 'hot dog', 'hot dogs', 'pepperoni', 'salami', 'prosciutto', 'deli meat', 'chicken breast', 'chicken thigh', 'chicken wings', 'chicken wing'] },
        { id: 'canned_beans', label: 'Canned Beans', color: '#78909c', keywords: ['canned bean', 'canned beans', 'black bean', 'black beans', 'kidney bean', 'kidney beans', 'pinto bean', 'pinto beans', 'chickpea', 'chickpeas', 'garbanzo', 'lentil', 'lentils', 'refried bean', 'refried beans'] },
        { id: 'dry_pasta', label: 'Dry Pasta', color: '#5366b1', keywords: ['spaghetti', 'penne', 'rigatoni', 'fettuccine', 'linguine', 'angel hair', 'pasta', 'noodle', 'noodles', 'elbow macaroni', 'rotini', 'farfalle', 'orzo', 'ditalini', 'stelline', 'lasagna noodle', 'lasagna noodles'] },
        { id: 'kid_pasta', label: 'Kid Pasta', color: '#ee9d43', keywords: ['mac and cheese', 'spaghetti-os', 'spaghettios', 'kid pasta', 'dino shapes', 'princess pasta', 'animal pasta', 'easy mac'] },
        { id: 'canned_veggies', label: 'Canned Veggies', color: '#ed8161', keywords: ['canned vegetable', 'canned vegetables', 'canned corn', 'canned peas', 'canned green bean', 'canned green beans', 'canned carrot', 'canned carrots', 'canned mushroom', 'canned mushrooms', 'canned spinach', 'canned mixed vegetable', 'canned mixed vegetables'] },
        { id: 'foreign_things', label: 'Foreign', color: '#b76dc6', keywords: ['soy sauce', 'teriyaki', 'sriracha', 'curry', 'kimchi', 'sushi', 'wasabi', 'hoisin', 'fish sauce', 'coconut milk', 'tahini', 'hummus', 'falafel', 'salsa', 'taco', 'enchilada', 'quesadilla'] },
        { id: 'nice_cheeses', label: 'Nice Cheeses', color: '#e91e63', keywords: ['parmesan', 'asiago', 'ricotta', 'provolone', 'gouda', 'brie', 'camembert', 'pecorino', 'manchego', 'fontina', 'gruyere', 'havarti', 'mascarpone', 'burrata', 'fresh mozzarella', 'mozzarella ball'] },
        { id: 'tortellini_pesto', label: 'Tortellini & Pesto', color: '#52a755', keywords: ['tortellini', 'pesto', 'ravioli', 'manicotti', 'cannelloni', 'gnocchi', 'agnolotti'] },
        { id: 'tofu_juices', label: 'Tofu & Juices', color: '#65ad69', keywords: ['tofu', 'tempeh', 'seitan', 'plant based', 'apple juice', 'grape juice', 'cranberry juice', 'grapefruit juice', 'grapefruit', 'vegetable juice', 'tomato juice', 'juice', 'lemonade', 'iced tea'] },
        { id: 'produce', label: 'Produce', color: '#4caf50', keywords: ['apple', 'banana', 'lettuce', 'tomato', 'onion', 'potato', 'carrot', 'broccoli', 'spinach', 'kale', 'celery', 'cucumber', 'avocado', 'garlic', 'ginger', 'lemon', 'lime', 'orange', 'grapes', 'strawberry', 'strawberries', 'blueberry', 'blueberries', 'raspberry', 'raspberries', 'blackberry', 'blackberries', 'cilantro', 'parsley', 'basil', 'zucchini', 'squash', 'cabbage', 'cauliflower', 'corn', 'green beans', 'peas', 'asparagus', 'eggplant', 'melon', 'watermelon', 'pineapple', 'mango', 'peach', 'plum', 'pear', 'kiwi', 'mushroom', 'sweet potato', 'bell pepper', 'jalapeno', 'beet', 'turnip', 'parsnip', 'herb', 'salad', 'sprouts', 'brussels sprouts'] }
    ];

    const OTHER = { id: 'other', label: 'Other', color: '#8b978e' };

    const categoryMatchers = [];
    for (const category of CATEGORIES) {
        for (const keyword of category.keywords) {
            const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            categoryMatchers.push({
                category,
                keyword,
                regex: new RegExp('(^|[^a-z0-9])' + escaped + '(?:s|es)?(?=$|[^a-z0-9])', 'i')
            });
        }
    }
    categoryMatchers.sort((a, b) => b.keyword.length - a.keyword.length);

    function categoryFor(name, overrides = state.categoryOverrides) {
        const key = cleanName(name);
        const override = overrides?.[key];
        if (override === 'other') return OTHER;
        if (override) {
            const assigned = CATEGORIES.find(c => c.id === override || c.label === override);
            if (assigned) return assigned;
        }
        const match = categoryMatchers.find(m => m.regex.test(key));
        return match?.category || OTHER;
    }

    /* =======================================================
       APPLICATION STATE & PERSISTENT OFFLINE QUEUE
       ======================================================= */

    function defaultStore() {
        return { id: 'stop-and-shop', name: 'Stop & Shop', direction: 'auto', calibration: {} };
    }

    function normalizeState(data = {}) {
        const overrides = (data.categoryOverrides && typeof data.categoryOverrides === 'object')
            ? { ...data.categoryOverrides }
            : {};

        const items = Array.isArray(data.items)
            ? data.items.filter(Boolean).map(item => ({
                ...item,
                id: item.id || uid(),
                name: String(item.name || '').trim(),
                completed: Boolean(item.completed),
                category: item.category || categoryFor(item.name, overrides).label,
                checkedAt: item.checkedAt ?? null
            }))
            : [];

        const trips = Array.isArray(data.trips)
            ? data.trips.filter(Boolean).map(trip => ({
                ...trip,
                id: trip.id || uid(),
                date: trip.date || new Date().toISOString(),
                items: Array.isArray(trip.items) ? trip.items : []
            }))
            : [];

        return {
            items,
            trips,
            categoryOverrides: overrides,
            categoryOrder: Array.isArray(data.categoryOrder) ? [...data.categoryOrder] : []
        };
    }

    let confirmedState = normalizeState({
        items: read('groceryItems', []),
        trips: read('trips', []),
        categoryOverrides: read('categoryOverrides', {}),
        categoryOrder: read('categoryOrder', [])
    });

    let pendingOps = read(PREFIX + 'pendingOps', []);
    if (!Array.isArray(pendingOps)) pendingOps = [];

    function applyOp(prev, op) {
        const base = normalizeState(prev);
        switch (op.type) {
            case 'add':
                if (base.items.some(i => i.id === op.item.id)) return base;
                return { ...base, items: [...base.items, op.item] };

            case 'toggle':
                return {
                    ...base,
                    items: base.items.map(i =>
                        i.id === op.id
                            ? { ...i, completed: op.completed, checkedAt: op.completed ? op.checkedAt : null }
                            : i
                    )
                };

            case 'edit':
                return {
                    ...base,
                    items: base.items.map(i =>
                        i.id === op.id
                            ? { ...i, name: op.name, category: categoryFor(op.name, base.categoryOverrides).label }
                            : i
                    )
                };

            case 'delete':
                return { ...base, items: base.items.filter(i => i.id !== op.id) };

            case 'override': {
                const overrides = { ...base.categoryOverrides };
                if (op.categoryId === null) delete overrides[op.key];
                else overrides[op.key] = op.categoryId;
                return {
                    ...base,
                    categoryOverrides: overrides,
                    items: base.items.map(i =>
                        cleanName(i.name) === op.key
                            ? { ...i, category: categoryFor(i.name, overrides).label }
                            : i
                    )
                };
            }

            case 'resetAllOverrides':
                return {
                    ...base,
                    categoryOverrides: {},
                    items: base.items.map(i => ({ ...i, category: categoryFor(i.name, {}).label }))
                };

            case 'reorder':
                return {
                    ...base,
                    categoryOrder: [
                        ...op.visible,
                        ...base.categoryOrder.filter(l => !op.visible.includes(l))
                    ]
                };

            case 'resetOrder':
                return { ...base, categoryOrder: [] };

            case 'uncheckAll':
                return {
                    ...base,
                    items: base.items.map(i => ({ ...i, completed: false, checkedAt: null }))
                };

            case 'clearCompleted':
                return {
                    ...base,
                    items: base.items.filter(i => !i.completed)
                };

            case 'completeTrip': {
                if (base.trips.some(t => t.id === op.tripId)) return base;
                const idSet = new Set(op.completedIds);
                const purchased = base.items.filter(i => i.completed && idSet.has(i.id));
                if (!purchased.length) return base;

                const trip = {
                    id: op.tripId,
                    date: new Date(op.finishedAt).toISOString(),
                    storeId: op.storeId,
                    storeName: op.storeName,
                    items: purchased.map(i => ({
                        name: i.name,
                        section: categoryFor(i.name, base.categoryOverrides).label,
                        checkedAt: i.checkedAt || null
                    }))
                };
                const purchasedIds = new Set(purchased.map(i => i.id));
                return {
                    ...base,
                    trips: [...base.trips, trip],
                    items: base.items.filter(i => !purchasedIds.has(i.id))
                };
            }

            case 'deleteTrip':
                return { ...base, trips: base.trips.filter(t => t.id !== op.tripId) };

            case 'editTrip':
                return {
                    ...base,
                    trips: base.trips.map(t =>
                        t.id === op.tripId
                            ? {
                                ...t,
                                storeName: op.storeName !== undefined ? op.storeName : t.storeName,
                                date: op.date || t.date
                            }
                            : t
                    )
                };

            case 'pruneTrips': {
                const removeSet = new Set(op.removeIds || []);
                return { ...base, trips: base.trips.filter(t => !removeSet.has(t.id)) };
            }

            case 'replaceAll':
                return normalizeState(op.data);

            default:
                return base;
        }
    }

    function computeState() {
        return pendingOps.reduce((acc, op) => applyOp(acc, op), confirmedState);
    }

    let state = computeState();

    function makeManualCalibrationPoint(lat, lng, source = 'manual') {
        const now = Date.now();
        return {
            lat,
            lng,
            accuracy: 3,
            spread: 0,
            source,
            history: [{
                id: `${source}-${now}-${Math.random().toString(36).slice(2, 6)}`,
                lat,
                lng,
                accuracy: 3,
                spread: 0,
                sampleCount: 5,
                recordedAt: now
            }],
            updatedAt: now
        };
    }

    let stores = read(PREFIX + 'stores', [defaultStore()]);
    if (!Array.isArray(stores) || !stores.length) stores = [defaultStore()];

    function applyHardcodedCalibrations() {
        const presets = CONFIG.storeCalibrations;
        if (!presets || typeof presets !== 'object') return;
        let changed = false;

        stores = stores.map(store => {
            const preset = presets[store.id];
            if (!preset || typeof preset !== 'object') return store;
            const version = String(preset.version || '1');
            if (store.appliedCalibrationVersion === version) return store;

            const nextCal = { ...(store.calibration || {}) };
            for (const key of ['frontLeft', 'frontRight', 'backLeft', 'backRight', 'entrance', 'checkout']) {
                const pt = preset[key];
                if (pt && Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lng))) {
                    nextCal[key] = makeManualCalibrationPoint(Number(pt.lat), Number(pt.lng), 'preset');
                }
            }
            changed = true;
            return { ...store, calibration: nextCal, appliedCalibrationVersion: version };
        });

        if (changed) save(PREFIX + 'stores', stores);
    }
    applyHardcodedCalibrations();

    let storeId = read(PREFIX + 'selectedStore', stores[0].id);
    let learnedTrips = read(PREFIX + 'learningTrips', []);
    if (!Array.isArray(learnedTrips)) learnedTrips = [];

    let session = read(PREFIX + 'session', null);
    if (session) {
        storeId = session.storeId || storeId;
        const lastActivity = session.resumedAt || session.startedAt || 0;
        if (session.active && Date.now() - lastActivity > SETTINGS.maxSessionHours * 3600000) {
            session.active = false;
        }
    }
    if (!stores.some(s => s.id === storeId)) storeId = stores[0].id;

    let listMode = read(PREFIX + 'listMode', 'categories');
    const savedMapMode = read(PREFIX + 'mapMode', 'list');
    let mapMode = ['list', 'all', 'heat', 'routes'].includes(savedMapMode) ? savedMapMode : 'list';
    let currentView = 'list';
    let lastNonAdminView = 'list';
    let collapsed = new Set(read('collapsedCategories', []));

    let model = new Map();
    let storeTrips = [];
    let geometry = null;
    let sortable = null;

    let syncBusy = false;
    let firebaseReady = false;
    let firestoreConfigured = false;
    let db = null;
    let syncDoc = null;
    let learningCollection = null;
    let storeCollection = null;
    let backupsCollection = null;
    let unsubscribeList = null;
    let unsubscribeTrips = null;
    let unsubscribeStores = null;
    let learningSyncMessage = '';

    let selectedKey = null;
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let hitTargets = [];

    let latestPosition = null;
    let watchId = null;
    let gpsMessage = '';
    let calibrationJob = null;

    const canvas = $('store-map');
    const ctx = canvas.getContext('2d');

    const adminListeners = new Set();
    function notifyAdmin(event = 'render') {
        adminListeners.forEach(fn => {
            try { fn(event); } catch (err) { console.warn('Admin listener error:', err); }
        });
    }

    function currentStore() {
        return stores.find(s => s.id === storeId) || stores[0];
    }

    function saveState() {
        save('groceryItems', state.items);
        save('trips', state.trips);
        save('categoryOverrides', state.categoryOverrides);
        save('categoryOrder', state.categoryOrder);
    }

    function savePendingOps() { save(PREFIX + 'pendingOps', pendingOps); }
    function saveStores() { save(PREFIX + 'stores', stores); }
    function saveSession() { save(PREFIX + 'session', session); }
    function saveLearning() { return save(PREFIX + 'learningTrips', learnedTrips); }
    function saveAliases() { save(PREFIX + 'aliases', aliases); }

    /* =======================================================
       FIREBASE & OFFLINE-SAFE SYNC ENGINE
       ======================================================= */

    function disconnectFirebase() {
        if (unsubscribeList) unsubscribeList();
        if (unsubscribeTrips) unsubscribeTrips();
        if (unsubscribeStores) unsubscribeStores();
        unsubscribeList = unsubscribeTrips = unsubscribeStores = null;
        firebaseReady = false;
    }

    function withTimeout(promise, ms) {
        return Promise.race([
            promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
        ]);
    }

    function connectFirebase() {
        disconnectFirebase();
        db = firebase.firestore();

        if (!firestoreConfigured) {
            firestoreConfigured = true;
            try {
                db.settings({ experimentalAutoDetectLongPolling: true });
            } catch (err) {
                console.warn('Firestore settings:', err);
            }
            db.enablePersistence({ synchronizeTabs: true }).catch(err => {
                if (err.code !== 'failed-precondition' && err.code !== 'unimplemented') {
                    console.warn('Firestore offline persistence:', err);
                }
            });
        }

        syncDoc = db.collection(CONFIG.collection).doc(CONFIG.document);
        learningCollection = syncDoc.collection('learningTrips');
        storeCollection = syncDoc.collection('learningStores');
        backupsCollection = syncDoc.collection('backups');
        firebaseReady = true;

        report('Syncing with Firebase…');

        unsubscribeList = syncDoc.onSnapshot(
            { includeMetadataChanges: true },
            snapshot => {
                if (snapshot.exists) {
                    confirmedState = normalizeState(snapshot.data());
                    state = computeState();
                    saveState();
                    renderAll();
                }

                if (pendingOps.length) {
                    flushPendingOps();
                } else if (!snapshot.metadata.fromCache) {
                    report('');
                } else {
                    report('Using cached list (offline)', false, true);
                }
            },
            err => {
                console.error('Firestore listener error:', err);
                report('Offline or sync blocked — working locally.', true, true);
            }
        );

        if (LEARNING_CLOUD) connectLearningCloud();
        if (pendingOps.length) flushPendingOps();
        notifyAdmin('firebaseReady');
    }

    function initializeFirebase() {
        if (!window.firebase || !CONFIG?.firebase || CONFIG.firebase.apiKey === 'YOUR_FIREBASE_API_KEY') {
            report('Local-only mode (Firebase config missing).', true);
            return;
        }
        try {
            if (!firebase.apps.length) firebase.initializeApp(CONFIG.firebase);

            if (CONFIG.requireAuthentication) {
                $('app-content').classList.add('hidden');
                firebase.auth().onAuthStateChanged(user => {
                    disconnectFirebase();
                    $('auth-panel').classList.toggle('hidden', Boolean(user));
                    $('app-content').classList.toggle('hidden', !user);
                    $('sign-out').classList.toggle('hidden', !user);
                    if (user) {
                        connectFirebase();
                    } else {
                        pauseShopping();
                        report('Sign in to access Grocery Gang.');
                    }
                });
            } else {
                connectFirebase();
            }
        } catch (err) {
            console.error(err);
            report('Firebase init failed — working locally.', true);
        }
    }

    $('auth-form').onsubmit = async event => {
        event.preventDefault();
        try {
            await firebase.auth().signInWithEmailAndPassword(
                $('auth-email').value.trim(),
                $('auth-password').value
            );
            $('auth-password').value = '';
            $('auth-message').textContent = '';
        } catch (err) {
            console.error(err);
            $('auth-message').textContent = 'Unable to sign in. Check your account details.';
        }
    };

    $('sign-out').onclick = async () => {
        pauseShopping();
        disconnectFirebase();
        await firebase.auth().signOut();
    };

    function queueOp(op) {
        pendingOps.push(op);
        savePendingOps();
        state = computeState();
        saveState();
        renderAll();
        return flushPendingOps();
    }

    async function flushPendingOps() {
        if (syncBusy || !pendingOps.length) return true;
        if (!firebaseReady || !syncDoc || navigator.onLine === false) {
            report(`Offline — ${pendingOps.length} change(s) queued locally`, false, true);
            notifyAdmin('queue');
            return false;
        }

        syncBusy = true;
        while (pendingOps.length) {
            const op = pendingOps[0];
            try {
                const updated = await withTimeout(db.runTransaction(async tx => {
                    const snap = await tx.get(syncDoc);
                    const serverRaw = snap.exists ? snap.data() : {};
                    const next = applyOp(serverRaw, op);

                    if (op.type === 'completeTrip' && op.learningTrip && LEARNING_CLOUD) {
                        const completedIds = new Set(
                            normalizeState(serverRaw).items.filter(i => i.completed).map(i => i.id)
                        );
                        const events = op.learningTrip.events.filter(e => completedIds.has(e.itemId));
                        if (events.length) {
                            tx.set(learningCollection.doc(op.learningTrip.id), { ...op.learningTrip, events });
                        }
                    }

                    // Preserve any unknown fields from serverRaw
                    tx.set(syncDoc, { ...serverRaw, ...next });
                    return next;
                }), 12000);

                confirmedState = updated;
                pendingOps.shift();
                savePendingOps();
                state = computeState();
                saveState();
                renderAll();
            } catch (err) {
                console.warn('Sync deferred:', err);
                report(
                    `Saved locally (${pendingOps.length} pending sync — tap Retry when back online)`,
                    true,
                    true
                );
                syncBusy = false;
                notifyAdmin('queue');
                return false;
            }
        }

        syncBusy = false;
        report('');
        notifyAdmin('queue');
        return true;
    }

    $('retry-sync-btn').onclick = async () => {
        if (!firebaseReady || !syncDoc) {
            report('Firebase not initialized — working locally.', true, false);
            return;
        }
        report('Retrying sync…');
        try {
            if (pendingOps.length) {
                const ok = await flushPendingOps();
                if (!ok && pendingOps.length) {
                    report(`Still offline (${pendingOps.length} change(s) queued locally)`, true, true);
                }
                return;
            }
            const snap = await withTimeout(syncDoc.get({ source: 'server' }), 10000);
            if (snap.exists) {
                confirmedState = normalizeState(snap.data());
                state = computeState();
                saveState();
                renderAll();
            }
            report('');
        } catch (err) {
            console.warn('Retry sync failed:', err);
            const msg = err?.message === 'timeout'
                ? 'Sync timed out — network or firewall may be blocking Firebase'
                : 'Still offline — using cached list';
            report(msg, true, true);
        }
    };

    window.addEventListener('online', () => {
        if (pendingOps.length) flushPendingOps();
        else report('');
    });

    setInterval(() => {
        if (pendingOps.length && navigator.onLine !== false) flushPendingOps();
    }, 20000);

    /* =======================================================
       OPTIONAL SHARED LEARNING CLOUD
       ======================================================= */

    function connectLearningCloud() {
        if (!LEARNING_CLOUD || !storeCollection || !learningCollection) return;
        learningSyncMessage = 'Syncing learning…';

        unsubscribeStores = storeCollection.onSnapshot(
            snapshot => {
                snapshot.forEach(doc => {
                    const incoming = doc.data();
                    if (!incoming.id || !incoming.name) return;
                    const idx = stores.findIndex(s => s.id === incoming.id);
                    if (idx === -1) stores.push(incoming);
                    else stores[idx] = incoming;
                });
                saveStores();
                refreshStoreSelector();
                rebuildLearning();
            },
            err => {
                console.warn('Store cloud sync unavailable:', err);
                learningSyncMessage = 'Local learning (cloud denied)';
                renderShoppingStatus();
            }
        );

        unsubscribeTrips = learningCollection.onSnapshot(
            snapshot => {
                const merged = new Map(learnedTrips.map(t => [t.id, t]));
                for (const change of snapshot.docChanges()) {
                    const trip = change.doc.data();
                    if (change.type === 'removed' || trip.deleted) {
                        merged.delete(change.doc.id);
                        continue;
                    }
                    if (Array.isArray(trip.events)) merged.set(change.doc.id, trip);
                }
                learnedTrips = [...merged.values()];
                saveLearning();
                learningSyncMessage = 'Shared learning';
                rebuildLearning();
            },
            err => {
                console.warn('Learning cloud sync unavailable:', err);
                learningSyncMessage = 'Local learning (cloud denied)';
                renderShoppingStatus();
            }
        );
    }

    async function updateStore(change, targetId = storeId) {
        const original = stores.find(s => s.id === targetId) || currentStore();
        const local = change(original);

        stores = stores.map(s => (s.id === local.id ? local : s));
        saveStores();
        refreshStoreSelector();
        rebuildLearning();

        if (!LEARNING_CLOUD || !firebaseReady || !storeCollection) return true;

        try {
            await db.runTransaction(async tx => {
                const ref = storeCollection.doc(original.id);
                const snap = await tx.get(ref);
                const prev = snap.exists ? snap.data() : original;
                tx.set(ref, change(prev));
            });
            return true;
        } catch (err) {
            console.warn('Cloud store save failed (saved locally):', err);
            toast('Saved store update locally.');
            return true;
        }
    }

    async function deleteStoreById(targetId) {
        if (session && session.storeId === targetId) {
            toast('Pause or discard your active shopping session for this store first.');
            return false;
        }
        if (stores.length <= 1) {
            toast('You need to keep at least one store.');
            return false;
        }
        const target = stores.find(s => s.id === targetId);
        if (!target) return false;

        stores = stores.filter(s => s.id !== targetId);
        learnedTrips = learnedTrips.filter(t => t.storeId !== targetId);
        if (storeId === targetId) {
            storeId = stores[0].id;
            save(PREFIX + 'selectedStore', storeId);
        }

        saveStores();
        saveLearning();

        if (LEARNING_CLOUD && firebaseReady && storeCollection) {
            storeCollection.doc(targetId).delete().catch(() => {});
        }

        $('calibration-detail').replaceChildren();
        resetMap();
        refreshStoreSelector();
        rebuildLearning();
        toast(`Deleted ${target.name}.`);
        return true;
    }

    /* =======================================================
       GROCERY LIST ACTIONS
       ======================================================= */

    $('item-name').addEventListener('input', event => {
        const name = event.target.value.trim();
        const container = $('detected-section');
        container.replaceChildren();
        if (name) container.appendChild(el('span', '', categoryFor(name).label));
    });

    function addItem(name) {
        name = String(name || '').trim();
        if (!name) return;

        const item = {
            id: uid(),
            name,
            category: categoryFor(name).label,
            completed: false,
            checkedAt: null
        };

        queueOp({ type: 'add', item });
        notify(name + ' added to the list 🛒');
        toast('Item added!');
    }

    $('item-form').onsubmit = event => {
        event.preventDefault();
        const input = $('item-name');
        const name = input.value.trim();
        if (!name) return;
        input.value = '';
        $('detected-section').replaceChildren();
        addItem(name);
        input.focus();
    };

    function editItem(item) {
        const value = prompt('Edit item:', item.name);
        const name = value?.trim();
        if (!name || name === item.name) return;

        queueOp({ type: 'edit', id: item.id, name });

        if (session) {
            session.events = session.events.map(ev =>
                ev.itemId === item.id
                    ? { ...ev, name, key: normalize(name), category: categoryFor(name).label }
                    : ev
            );
            saveSession();
        }
    }

    function deleteItem(id) {
        queueOp({ type: 'delete', id });
        if (session) {
            session.events = session.events.filter(ev => ev.itemId !== id);
            saveSession();
            renderShoppingStatus();
        }
    }

    function toggleComplete(id) {
        const item = state.items.find(entry => entry.id === id);
        if (!item) return;

        const completed = !item.completed;
        const checkedAt = Date.now();

        if (session) {
            session.events = session.events.filter(entry => entry.itemId !== id);
            if (completed && session.active) {
                session.events.push({
                    itemId: item.id,
                    name: item.name,
                    key: normalize(item.name),
                    category: categoryFor(item.name).label,
                    checkedAt,
                    location: usablePosition()
                });
            }
            saveSession();
        }

        queueOp({ type: 'toggle', id, completed, checkedAt });
    }

    function showCategoryPicker(item) {
        const dialog = $('category-dialog');
        const container = $('category-options');
        container.replaceChildren();

        const key = cleanName(item.name);

        const autoOpt = btn('', () => {
            dialog.close();
            queueOp({ type: 'override', key, categoryId: null });
        }, 'category-option');
        const autoDot = el('span', 'category-dot');
        autoDot.style.background = '#999999';
        autoOpt.append(autoDot, document.createTextNode('Auto-detect (Reset)'));
        container.appendChild(autoOpt);

        for (const category of [...CATEGORIES, OTHER]) {
            const option = btn('', () => {
                dialog.close();
                queueOp({ type: 'override', key, categoryId: category.id });
            }, 'category-option');

            const dot = el('span', 'category-dot');
            dot.style.background = category.color;
            option.append(dot, document.createTextNode(category.label));
            container.appendChild(option);
        }

        dialog.showModal();
    }

    $('close-category-dialog').onclick = () => $('category-dialog').close();
    $('category-dialog').addEventListener('click', e => {
        if (e.target === $('category-dialog')) $('category-dialog').close();
    });

    /* =======================================================
       SHOPPING SESSION & GPS (Phone-Lock Safe)
       ======================================================= */

    function usablePosition() {
        if (!session?.active || !latestPosition) return null;
        if (Date.now() - latestPosition.timestamp > SETTINGS.maxPositionAge) return null;
        if (latestPosition.accuracy > SETTINGS.maxAccuracy) return null;
        return { ...latestPosition };
    }

    function startGPS() {
        if (!navigator.geolocation) {
            gpsMessage = 'Location unavailable';
            renderShoppingStatus();
            return;
        }
        if (watchId !== null) return;

        latestPosition = null;
        gpsMessage = 'Finding GPS…';

        watchId = navigator.geolocation.watchPosition(
            position => {
                if (!session?.active) return;
                latestPosition = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    accuracy: position.coords.accuracy,
                    timestamp: position.timestamp || Date.now()
                };
                gpsMessage = '';
                captureCalibrationReading(latestPosition);
                renderShoppingStatus();

                if (currentView === 'map') {
                    drawMap();
                    renderSuggestions();
                }
            },
            error => {
                latestPosition = null;
                gpsMessage = error.code === 1
                    ? 'Location denied; learning order only'
                    : 'Waiting for indoor GPS; learning order';
                renderShoppingStatus();
            },
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 25000 }
        );
    }

    function stopGPS() {
        cancelCalibration();
        if (watchId !== null) navigator.geolocation.clearWatch(watchId);
        watchId = null;
        latestPosition = null;
        gpsMessage = '';
    }

    function startShopping() {
        if (!session) {
            session = { id: uid(), storeId, deviceId, startedAt: Date.now(), events: [] };
        }
        session.active = true;
        session.resumedAt = Date.now();
        saveSession();
        startGPS();
        renderAll();
    }

    function pauseShopping() {
        if (!session) return;
        session.active = false;
        stopGPS();
        saveSession();
        renderAll();
    }

    $('shopping-toggle').onclick = () => (session?.active ? pauseShopping() : startShopping());

    $('discard-session').onclick = () => {
        if (!confirm('Discard this learning session? Your grocery list will not change.')) return;
        stopGPS();
        session = null;
        saveSession();
        renderAll();
    };

    function completeTrip() {
        const completed = state.items.filter(item => item.completed);
        if (!completed.length) return;

        const store = currentStore();
        const completedIds = completed.map(item => item.id);
        const completedSet = new Set(completedIds);
        const tripId = session?.id || uid();
        const finishedAt = Date.now();

        const events = (session?.events || [])
            .filter(ev => completedSet.has(ev.itemId))
            .map(ev => {
                const item = completed.find(entry => entry.id === ev.itemId);
                return {
                    ...ev,
                    name: item.name,
                    key: normalize(item.name),
                    category: categoryFor(item.name).label
                };
            })
            .sort((a, b) => a.checkedAt - b.checkedAt);

        const learningTrip = events.length
            ? { id: tripId, storeId: store.id, deviceId, startedAt: session.startedAt, finishedAt, events }
            : null;

        if (learningTrip) {
            learnedTrips = [learningTrip, ...learnedTrips.filter(t => t.id !== tripId)];
            saveLearning();
        }

        session = null;
        saveSession();
        stopGPS();

        queueOp({
            type: 'completeTrip',
            tripId,
            completedIds,
            finishedAt,
            storeId: store.id,
            storeName: store.name,
            learningTrip
        });

        rebuildLearning();
        notify('Grocery trip completed - heading home!🏡');
        toast(events.length ? 'Trip completed! Grocery Gang is learning.' : 'Trip completed!');
        notifyAdmin('tripCompleted');
    }

    $('complete-trip-btn').onclick = completeTrip;

    // Sleep/wake friendly: pause GPS radio when phone locks, auto-resume when unlocked
    document.addEventListener('visibilitychange', () => {
        if (!session?.active) return;
        if (document.hidden) {
            stopGPS();
        } else {
            if (Date.now() - (session.resumedAt || session.startedAt) > SETTINGS.maxSessionHours * 3600000) {
                pauseShopping();
                toast('Shopping session automatically paused.');
            } else {
                startGPS();
                renderShoppingStatus();
            }
        }
    });

    setInterval(() => {
        if (!session?.active || document.hidden) return;
        if (Date.now() - (session.resumedAt || session.startedAt) > SETTINGS.maxSessionHours * 3600000) {
            pauseShopping();
            toast('Shopping session automatically paused.');
            return;
        }
        renderShoppingStatus();
        if (currentView === 'map') {
            drawMap();
            renderSuggestions();
        }
    }, 6000);

    /* =======================================================
       STORE MANAGEMENT
       ======================================================= */

    function refreshStoreSelector() {
        const select = $('store-select');
        select.replaceChildren();
        for (const store of stores) {
            const option = el('option', '', store.name);
            option.value = store.id;
            option.selected = store.id === storeId;
            select.appendChild(option);
        }
        select.disabled = Boolean(session);
        $('add-store').disabled = Boolean(session);
        $('route-direction').value = currentStore().direction || 'auto';
    }

    function selectStoreById(id) {
        if (session) {
            toast('Pause or finish your shopping session before switching stores.');
            return false;
        }
        if (!stores.some(s => s.id === id)) return false;
        storeId = id;
        save(PREFIX + 'selectedStore', storeId);
        $('calibration-detail').replaceChildren();
        resetMap();
        refreshStoreSelector();
        rebuildLearning();
        return true;
    }

    function addStoreByName(name) {
        if (session) {
            toast('Pause or finish your shopping session before adding a store.');
            return null;
        }
        const trimmed = String(name || '').trim();
        if (!trimmed) return null;

        const store = { id: uid(), name: trimmed, direction: 'auto', calibration: {} };
        stores.push(store);
        storeId = store.id;
        saveStores();
        save(PREFIX + 'selectedStore', storeId);

        if (LEARNING_CLOUD && firebaseReady && storeCollection) {
            storeCollection.doc(store.id).set(store).catch(() => {});
        }

        resetMap();
        refreshStoreSelector();
        rebuildLearning();
        return store;
    }

    $('store-select').onchange = event => selectStoreById(event.target.value);

    $('add-store').onclick = () => {
        if (session) return;
        const name = prompt('Store name:')?.trim();
        if (name) addStoreByName(name);
    };

    $('rename-store').onclick = async () => {
        const name = prompt('Store name:', currentStore().name)?.trim();
        if (!name) return;
        await updateStore(store => ({ ...store, name }));
    };

    $('route-direction').onchange = async event => {
        const direction = event.target.value;
        await updateStore(store => ({ ...store, direction }));
    };

    /* =======================================================
       GEOGRAPHIC MATH & SIX-POINT CALIBRATION
       ======================================================= */

    function offset(origin, point) {
        return {
            x: (point.lng - origin.lng) * 111320 * Math.cos(origin.lat * RAD),
            y: (point.lat - origin.lat) * 111320
        };
    }

    function distance(a, b) {
        if (!a || !b) return Infinity;
        const d = offset(a, b);
        return Math.hypot(d.x, d.y);
    }

    function recency(ts) {
        const ageDays = Math.max(0, (Date.now() - ts) / DAY);
        return Math.pow(0.5, ageDays / SETTINGS.locationHalfLifeDays);
    }

    function computeStoreGeometry(cal = {}) {
        const { frontLeft: fl, frontRight: fr, backLeft: bl, backRight: br } = cal;
        if (!fl || !fr || !bl || !br) return null;

        const front = distance(fl, fr);
        const back = distance(bl, br);
        const left = distance(fl, bl);
        const right = distance(fr, br);
        const width = (front + back) / 2;
        const depth = (left + right) / 2;

        const fv = offset(fl, fr);
        const bv = offset(bl, br);
        const lv = offset(fl, bl);
        const rv = offset(fr, br);

        const horiz = { x: (fv.x + bv.x) / 2, y: (fv.y + bv.y) / 2 };
        const vert = { x: (lv.x + rv.x) / 2, y: (lv.y + rv.y) / 2 };
        const hLen = Math.hypot(horiz.x, horiz.y);
        const vLen = Math.hypot(vert.x, vert.y);
        const det = horiz.x * vert.y - horiz.y * vert.x;
        const shapeError = Math.abs(horiz.x * vert.x + horiz.y * vert.y) / Math.max(1, hLen * vLen);

        const valid = width >= 12 && depth >= 12 && det > 0 && hLen > 5 && vLen > 5 &&
            shapeError < 0.5 && Math.abs(front - back) / width < 0.5 && Math.abs(left - right) / depth < 0.5;

        const center = {
            lat: (fl.lat + fr.lat + bl.lat + br.lat) / 4,
            lng: (fl.lng + fr.lng + bl.lng + br.lng) / 4
        };
        const xAxis = { x: horiz.x / Math.max(hLen, 0.001), y: horiz.y / Math.max(hLen, 0.001) };
        const yAxis = { x: -xAxis.y, y: xAxis.x };

        function local(pos) {
            const d = offset(center, pos);
            return { x: d.x * xAxis.x + d.y * xAxis.y, y: d.x * yAxis.x + d.y * yAxis.y };
        }

        function outsideDistance(pos) {
            const p = local(pos);
            return Math.hypot(Math.max(0, Math.abs(p.x) - width / 2), Math.max(0, Math.abs(p.y) - depth / 2));
        }

        return { center, width, depth, valid, det, shapeError, front, back, left, right, local, outsideDistance };
    }

    function getStoreGeometry() {
        return computeStoreGeometry(currentStore().calibration || {});
    }

    function boundaryWeight(pos) {
        if (!pos) return 0;
        if (!geometry?.valid) return 1;
        const outside = geometry.outsideDistance(pos);
        const allowance = Math.min(12, (pos.accuracy || 20) * 0.4);
        const adjusted = Math.max(0, outside - allowance);
        if (adjusted <= SETTINGS.boundaryGraceMeters) return 1;
        if (adjusted >= SETTINGS.boundaryRejectMeters) return 0;
        return 1 - (adjusted - SETTINGS.boundaryGraceMeters) / (SETTINGS.boundaryRejectMeters - SETTINGS.boundaryGraceMeters);
    }

    const POINTS = {
        frontLeft: 'Front Left',
        frontRight: 'Front Right',
        backLeft: 'Back Left',
        backRight: 'Back Right',
        entrance: 'Entrance',
        checkout: 'Checkout'
    };

    function calibrationCenter(samples) {
        if (!samples.length) return null;
        const initial = { lat: median(samples.map(s => s.lat)), lng: median(samples.map(s => s.lng)) };
        const distances = samples.map(s => distance(initial, s));
        const cutoff = Math.max(8, median(distances) * 2.8);
        const accepted = samples.length < 4 ? samples : samples.filter(s => distance(initial, s) <= cutoff);

        let total = 0, lat = 0, lng = 0;
        for (const s of accepted) {
            const acc = Math.max(3, s.accuracy || 30);
            const w = 1 / (acc * acc);
            total += w;
            lat += s.lat * w;
            lng += s.lng * w;
        }
        if (!total) return null;
        const center = { lat: lat / total, lng: lng / total, accuracy: median(accepted.map(s => s.accuracy)), samples: accepted.length };
        center.spread = median(accepted.map(s => distance(center, s)));
        return center;
    }

    function beginCalibration(key, replace = false) {
        if (!session?.active) {
            toast('Tap Start Shopping before calibrating.');
            return;
        }
        if (calibrationJob) return;

        calibrationJob = {
            key, replace, storeId,
            startedAt: Date.now(),
            samples: [],
            timestamps: new Set(),
            timer: null
        };

        if (latestPosition && Date.now() - latestPosition.timestamp < 10000 && latestPosition.accuracy <= SETTINGS.calibrationMaxAccuracy) {
            calibrationJob.samples.push({ ...latestPosition });
            calibrationJob.timestamps.add(latestPosition.timestamp);
        }

        $('calibration-detail').replaceChildren();
        $('calibration-live').classList.remove('hidden');
        $('calibration-live-title').textContent = '📍 Calibrating ' + POINTS[key];

        calibrationJob.timer = setInterval(() => {
            const job = calibrationJob;
            if (!job) return;
            const elapsed = Date.now() - job.startedAt;
            updateCalibrationProgress();
            if ((elapsed >= SETTINGS.calibrationMinDuration && job.samples.length >= SETTINGS.calibrationTargetSamples) ||
                elapsed >= SETTINGS.calibrationMaxDuration) {
                finishCalibration();
            }
        }, 250);

        updateCalibrationProgress();
        renderCalibration();
    }

    function captureCalibrationReading(pos) {
        const job = calibrationJob;
        if (!job || job.storeId !== storeId) return;
        if (pos.accuracy > SETTINGS.calibrationMaxAccuracy) return;
        if (job.timestamps.has(pos.timestamp)) return;
        job.timestamps.add(pos.timestamp);
        job.samples.push({ ...pos });
        updateCalibrationProgress();
    }

    function updateCalibrationProgress() {
        const job = calibrationJob;
        if (!job) return;
        const elapsed = Date.now() - job.startedAt;
        const progress = clamp(
            Math.max(
                Math.min(job.samples.length / SETTINGS.calibrationTargetSamples, elapsed / SETTINGS.calibrationMinDuration),
                elapsed / SETTINGS.calibrationMaxDuration
            ), 0, 1
        );
        $('calibration-live-progress').style.width = (progress * 100) + '%';
        const remaining = Math.max(0, Math.ceil((SETTINGS.calibrationMaxDuration - elapsed) / 1000));
        const acc = job.samples.length ? ' · ±' + median(job.samples.map(s => s.accuracy)).toFixed(0) + 'm' : '';
        $('calibration-live-status').textContent =
            `${job.samples.length} readings${acc} · Up to ${remaining}s left. Stay nearby.`;
    }

    function cancelCalibration() {
        if (!calibrationJob) return;
        clearInterval(calibrationJob.timer);
        calibrationJob = null;
        $('calibration-live').classList.add('hidden');
        renderCalibration();
    }

    async function finishCalibration() {
        if (!calibrationJob) return;
        const job = calibrationJob;
        cancelCalibration();
        if (job.storeId !== storeId) return;

        if (!job.samples.length) {
            toast('No indoor GPS fix yet. Try again near an aisle end or exterior wall.');
            return;
        }

        const estimate = calibrationCenter(job.samples);
        if (!estimate) return;

        const obs = {
            id: uid(),
            lat: estimate.lat,
            lng: estimate.lng,
            accuracy: estimate.accuracy,
            spread: estimate.spread,
            sampleCount: estimate.samples,
            recordedAt: Date.now()
        };

        await updateStore(store => {
            const calibration = { ...(store.calibration || {}) };
            const history = job.replace ? [] : [...(calibration[job.key]?.history || [])];
            if (!history.some(e => e.id === obs.id)) history.push(obs);
            const retained = history.slice(-SETTINGS.calibrationHistoryLimit);
            const combined = calibrationCenter(retained);
            calibration[job.key] = {
                lat: combined.lat,
                lng: combined.lng,
                accuracy: combined.accuracy,
                spread: combined.spread,
                history: retained,
                updatedAt: obs.recordedAt
            };
            return { ...store, calibration };
        });

        resetMap();
        drawMap();
        showCalibrationPoint(job.key);
        toast(POINTS[job.key] + ' calibrated.');
    }

    function showCalibrationPoint(key) {
        if (calibrationJob) return;
        const point = currentStore().calibration?.[key];
        if (!point) {
            beginCalibration(key);
            return;
        }

        const container = $('calibration-detail');
        container.replaceChildren();
        const detail = el('div', 'detail-box');
        const history = point.history || [];
        const readings = history.reduce((sum, r) => sum + (r.sampleCount || 1), 0);

        detail.append(
            el('strong', '', POINTS[key]),
            el('div', '', `${history.length} calibration session(s) · ${readings} readings`),
            el('div', 'muted', `Typical GPS accuracy: ±${Math.round(point.accuracy || 0)}m`),
            btn('Refine Location', () => beginCalibration(key), 'btn primary full'),
            btn('Replace Location', () => {
                if (confirm('Replace previous readings for this point?')) beginCalibration(key, true);
            }, 'btn secondary full'),
            btn('Remove Point', async () => {
                if (!confirm('Remove this calibration point?')) return;
                await updateStore(store => {
                    const calibration = { ...(store.calibration || {}) };
                    delete calibration[key];
                    return { ...store, calibration };
                });
                container.replaceChildren();
                resetMap();
                drawMap();
            }, 'btn danger full')
        );
        container.appendChild(detail);
    }

    function renderCalibration() {
        const cal = currentStore().calibration || {};
        const count = Object.keys(POINTS).filter(k => Boolean(cal[k])).length;
        $('calibration-progress').style.width = (count / 6 * 100) + '%';
        $('calibration-count').textContent = `${count} of 6 calibration points recorded`;

        document.querySelectorAll('.cal-point').forEach(button => {
            const key = button.dataset.point;
            const point = cal[key];
            const samples = (point?.history || []).reduce((s, e) => s + (e.sampleCount || 1), 0);
            const prelim = Boolean(point && samples < 3);
            button.textContent = (!point ? '○ ' : prelim ? '⚠ ' : '✓ ') + POINTS[key];
            button.classList.toggle('recorded', Boolean(point));
            button.classList.toggle('preliminary', prelim);
            button.disabled = Boolean(calibrationJob);
        });

        $('reset-calibration').disabled = Boolean(calibrationJob);
        const dim = $('store-dimensions');
        const status = $('calibration-status');
        status.className = 'muted';

        if (!geometry) {
            dim.textContent = 'Awaiting four corners';
            status.textContent = 'North-up map until all four corners are recorded.';
        } else if (!geometry.valid) {
            dim.textContent = 'Check calibration';
            status.textContent = '⚠ Corner points look inconsistent. Refine or verify orientation.';
            status.classList.add('error');
        } else {
            dim.textContent = `${Math.round(geometry.width)}m × ${Math.round(geometry.depth)}m`;
            status.textContent = '✓ Store boundaries calibrated. Back of store faces upward.';
            status.classList.add('good');
        }
    }

    document.querySelectorAll('.cal-point').forEach(b => {
        b.onclick = () => showCalibrationPoint(b.dataset.point);
    });
    $('cancel-calibration').onclick = cancelCalibration;
    $('reset-calibration').onclick = async () => {
        if (!confirm('Reset all six calibration points? Historical product observations will be kept.')) return;
        await updateStore(store => ({ ...store, calibration: {} }));
        $('calibration-detail').replaceChildren();
        resetMap();
        drawMap();
    };

    /* =======================================================
       LOCATION & SEQUENCE LEARNING MODEL
       ======================================================= */

    function estimateLocation(samples) {
        const usable = samples
            .filter(s => s.location && s.location.accuracy <= SETTINGS.maxAccuracy && boundaryWeight(s.location) > 0)
            .sort((a, b) => b.checkedAt - a.checkedAt)
            .slice(0, SETTINGS.maxLocationSamples);

        if (!usable.length) return null;

        const center = { lat: median(usable.map(s => s.location.lat)), lng: median(usable.map(s => s.location.lng)) };
        const distances = usable.map(s => distance(center, s.location));
        const cutoff = Math.max(SETTINGS.outlierMeters, median(distances) * 2.5);
        const accepted = usable.length < 4 ? usable : usable.filter(s => distance(center, s.location) <= cutoff);

        let totalW = 0, lat = 0, lng = 0;
        for (const s of accepted) {
            const acc = Math.max(3, s.location.accuracy);
            const w = recency(s.checkedAt) * boundaryWeight(s.location) / (acc * acc);
            totalW += w;
            lat += s.location.lat * w;
            lng += s.location.lng * w;
        }
        if (!totalW) return null;

        const est = { lat: lat / totalW, lng: lng / totalW };
        const spread = median(accepted.map(s => distance(est, s.location)));
        const accuracy = median(accepted.map(s => s.location.accuracy));
        const trips = new Set(accepted.map(s => s.tripId)).size;

        let confidence = 'Low';
        if (trips >= 5 && spread <= 10 && accuracy <= 15) confidence = 'High';
        else if (trips >= 2 && spread <= 20 && accuracy <= 30) confidence = 'Moderate';

        return { ...est, spread, accuracy, confidence, count: accepted.length, samples: accepted };
    }

    function buildModel() {
        model = new Map();
        geometry = getStoreGeometry();
        storeTrips = learnedTrips
            .filter(t => t.storeId === storeId)
            .sort((a, b) => b.finishedAt - a.finishedAt)
            .slice(0, SETTINGS.learningTripLimit);

        function productFor(ev) {
            const key = normalize(ev.key || ev.name);
            if (!model.has(key)) {
                model.set(key, {
                    key,
                    name: ev.name,
                    category: ev.category,
                    samples: [],
                    associations: new Map(),
                    trips: new Set(),
                    progressTotal: 0,
                    progressWeight: 0,
                    lastPurchased: 0,
                    location: null,
                    progress: null
                });
            }
            return model.get(key);
        }

        function associate(product, key, score) {
            product.associations.set(key, (product.associations.get(key) || 0) + score);
        }

        for (const trip of storeTrips) {
            const events = [...(trip.events || [])].sort((a, b) => a.checkedAt - b.checkedAt);
            const w = recency(trip.finishedAt);

            for (let i = 0; i < events.length; i++) {
                const ev = events[i];
                const evKey = normalize(ev.key || ev.name);
                const product = productFor(ev);
                product.trips.add(trip.id);
                product.lastPurchased = Math.max(product.lastPurchased, ev.checkedAt);
                product.samples.push({ ...ev, key: evKey, tripId: trip.id });

                if (events.length >= 3) {
                    product.progressTotal += (i / (events.length - 1)) * w;
                    product.progressWeight += w;
                }

                for (let j = i + 1; j < events.length && j <= i + SETTINGS.relationshipSteps; j++) {
                    const other = events[j];
                    const otherKey = normalize(other.key || other.name);
                    if (evKey === otherKey) continue;
                    const secs = (other.checkedAt - ev.checkedAt) / 1000;
                    if (secs > SETTINGS.relationshipSeconds) break;
                    const score = w * Math.exp(-secs / 35) * (secs < 2 ? 0.25 : 1) / (j - i);
                    associate(product, otherKey, score);
                    associate(productFor(other), evKey, score);
                }
            }
        }

        for (const product of model.values()) {
            product.location = estimateLocation(product.samples);
            product.progress = product.progressWeight ? product.progressTotal / product.progressWeight : null;
        }
    }

    function rebuildLearning() {
        buildModel();
        renderAll();
    }

    function relatedProducts(product) {
        if (!product) return [];
        return [...product.associations.entries()]
            .map(([key, score]) => ({ product: model.get(key), score }))
            .filter(e => e.product)
            .sort((a, b) => b.score - a.score);
    }

    /* =======================================================
       SMART ROUTE
       ======================================================= */

    function directionProgress(loc) {
        const dir = currentStore().direction;
        if (!loc || !geometry?.valid || dir === 'auto') return null;
        const p = geometry.local(loc);
        const ent = currentStore().calibration?.entrance;
        const start = ent ? geometry.local(ent) : { x: -geometry.width / 2, y: -geometry.depth / 2 };
        const startA = Math.atan2(start.y / (geometry.depth / 2), start.x / (geometry.width / 2));
        const targetA = Math.atan2(p.y / Math.max(geometry.depth / 2, 1), p.x / Math.max(geometry.width / 2, 1));
        const circle = Math.PI * 2;
        const diff = dir === 'counterclockwise' ? targetA - startA : startA - targetA;
        return ((diff % circle + circle) % circle) / circle;
    }

    function predictedProgress(item) {
        const product = model.get(normalize(item.name));
        const dir = directionProgress(product?.location);
        if (product?.progress != null) return dir !== null ? product.progress * 0.85 + dir * 0.15 : product.progress;
        if (dir !== null) return dir;

        const cat = categoryFor(item.name).label;
        const similar = [...model.values()].filter(p => cat !== 'Other' && p.category === cat && p.progress !== null);
        if (similar.length) return median(similar.map(p => p.progress));
        return 1.1;
    }

    function smartRoute() {
        const active = state.items.filter(i => !i.completed);
        const lastEvent = session?.events.at(-1);
        const lastProduct = lastEvent ? model.get(normalize(lastEvent.key || lastEvent.name)) : null;
        const pos = usablePosition();

        return active.map(item => {
            const key = normalize(item.name);
            const product = model.get(key);
            const nearbyDistance = distance(pos, product?.location);
            let score = predictedProgress(item);
            if (nearbyDistance < SETTINGS.nearbyMeters) score -= 1.5;
            const rel = lastProduct?.associations.get(key) || 0;
            score -= Math.min(0.65, rel * 0.18);
            return { item, product, score, nearbyDistance };
        }).sort((a, b) => a.score - b.score);
    }

    /* =======================================================
       LIST RENDERING
       ======================================================= */

    function productRow(item, options = {}) {
        const row = el('div', 'product-row');
        if (item.completed) row.classList.add('completed');

        if (options.number != null) row.appendChild(el('span', 'route-number', String(options.number)));

        const checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.checked = item.completed;
        checkbox.setAttribute('aria-label', 'Check off ' + item.name);
        checkbox.onchange = () => toggleComplete(item.id);
        row.appendChild(checkbox);

        const info = el('div', 'product-info');
        const name = el('div', 'product-name', item.name);
        name.onclick = () => editItem(item);
        info.appendChild(name);
        if (options.note) info.appendChild(el('small', '', options.note));
        row.appendChild(info);

        if (options.find && model.has(normalize(item.name))) {
            row.appendChild(btn('Find', () => {
                mapMode = 'all';
                save(PREFIX + 'mapMode', mapMode);
                switchView('map');
                selectProduct(normalize(item.name));
            }, 'small-button find'));
        }

        if (options.edit !== false) {
            row.appendChild(btn('Move', () => showCategoryPicker(item), 'small-button'));
            const remove = btn('✕', () => deleteItem(item.id), 'delete-button');
            remove.setAttribute('aria-label', 'Delete ' + item.name);
            row.appendChild(remove);
        }

        return row;
    }

    function renderList() {
        const container = $('list-view');
        if (sortable) { sortable.destroy(); sortable = null; }
        container.replaceChildren();

        if (!state.items.length) {
            container.appendChild(el('div', 'empty-state', 'Your grocery list is empty. Start adding items!'));
            return;
        }

        if (listMode === 'route') {
            const panel = el('div', 'panel');
            const header = el('div', 'route-header');
            header.appendChild(el('div', 'subtitle', '🛒 Smart Route'));
            if (session?.active) {
                header.appendChild(btn('↻ Refresh Order', () => renderList(), 'small-button'));
            }
            panel.appendChild(header);

            if (!storeTrips.length) {
                panel.appendChild(el('div', 'muted', 'Start Shopping and complete a trip to learn your usual route (works even without GPS).'));
            }

            smartRoute().forEach((entry, idx) => {
                let note = 'Still learning';
                if (entry.nearbyDistance < SETTINGS.nearbyMeters) note = '📍 Possibly nearby';
                else if (entry.product?.progress != null) note = `Usually ~${Math.round(entry.product.progress * 100)}% through your trip`;
                panel.appendChild(productRow(entry.item, { number: idx + 1, note, find: true, edit: false }));
            });

            const completed = state.items.filter(i => i.completed);
            if (completed.length) {
                panel.appendChild(el('div', 'subtitle', 'In your cart'));
                completed.forEach(item => panel.appendChild(productRow(item, { edit: false })));
            }
            container.appendChild(panel);
            return;
        }

        const grouped = new Map();
        for (const item of state.items) {
            const cat = categoryFor(item.name);
            if (!grouped.has(cat.label)) grouped.set(cat.label, { category: cat, items: [] });
            grouped.get(cat.label).items.push(item);
        }

        const defaultOrder = [...CATEGORIES.map(c => c.label), 'Other'];
        const order = [...state.categoryOrder, ...defaultOrder.filter(l => !state.categoryOrder.includes(l))];
        const grid = el('div', 'section-grid');

        for (const label of order) {
            if (!grouped.has(label)) continue;
            const group = grouped.get(label);
            const card = el('div', 'section-card');
            card.dataset.category = label;
            card.style.borderTopColor = group.category.color;
            card.classList.toggle('collapsed', collapsed.has(label));

            const header = el('div', 'section-card-header');
            const handle = el('span', 'drag-handle', '⠿');
            handle.onclick = e => e.stopPropagation();

            const title = el('h3', 'section-card-title', label);
            title.style.color = group.category.color;

            const activeCount = group.items.filter(i => !i.completed).length;
            const count = el('span', 'section-card-count', `${activeCount} item${activeCount === 1 ? '' : 's'}`);
            const arrow = el('span', 'collapse-arrow', '▼');

            header.append(handle, title, count, arrow);
            header.onclick = () => {
                const isCollapsed = card.classList.toggle('collapsed');
                if (isCollapsed) collapsed.add(label); else collapsed.delete(label);
                save('collapsedCategories', [...collapsed]);
            };

            const contents = el('div', 'card-items');
            for (const item of group.items) contents.appendChild(productRow(item));

            card.append(header, contents);
            grid.appendChild(card);
        }

        container.appendChild(grid);

        if (window.Sortable && grid.children.length > 1) {
            sortable = new Sortable(grid, {
                handle: '.drag-handle',
                animation: 150,
                onEnd() {
                    const visible = Array.from(grid.children).map(c => c.dataset.category);
                    queueOp({ type: 'reorder', visible });
                }
            });
        }
    }

    /* =======================================================
       GPS CANVAS MAP PROJECTION & RENDERING
       ======================================================= */

    function createProjection(locations) {
        if (geometry?.valid) {
            const range = Math.max(geometry.width, geometry.depth) + 18;
            const scale = 880 / range * zoom;
            const project = pos => {
                const p = geometry.local(pos);
                return { x: 500 + p.x * scale + panX, y: 500 - p.y * scale + panY };
            };
            return {
                project, scale,
                bounds: {
                    x: 500 - geometry.width * scale / 2 + panX,
                    y: 500 - geometry.depth * scale / 2 + panY,
                    width: geometry.width * scale,
                    height: geometry.depth * scale
                }
            };
        }

        const anchor = { lat: median(locations.map(p => p.lat)), lng: median(locations.map(p => p.lng)) };
        const pts = locations.map(l => offset(anchor, l));
        const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
        const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
        const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
        const range = Math.max(55, Math.max(...xs) - Math.min(...xs) + 25, Math.max(...ys) - Math.min(...ys) + 25);
        const scale = 880 / range * zoom;

        return {
            project: pos => {
                const p = offset(anchor, pos);
                return { x: 500 + (p.x - cx) * scale + panX, y: 500 - (p.y - cy) * scale + panY };
            },
            scale,
            bounds: null
        };
    }

    function themeColor(name) {
        return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    }

    function circle(x, y, r, color) {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
    }

    function drawLabel(text, x, y, color) {
        ctx.font = '600 25px -apple-system, sans-serif';
        const width = ctx.measureText(text).width + 24;
        const left = clamp(x - width / 2, 5, Math.max(5, 995 - width));
        ctx.fillStyle = themeColor('--map-label');
        ctx.fillRect(left, y - 29, width, 40);
        ctx.textAlign = 'center';
        ctx.fillStyle = color;
        ctx.fillText(text, left + width / 2, y);
    }

    function drawHeat(x, y, radius, strength) {
        const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
        g.addColorStop(0, `rgba(232,52,29,${strength})`);
        g.addColorStop(0.35, `rgba(255,148,0,${strength * 0.8})`);
        g.addColorStop(0.7, `rgba(255,220,20,${strength * 0.45})`);
        g.addColorStop(1, 'rgba(255,220,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }

    function drawRoute(points, project, color, width, dashed) {
        if (points.length < 2) return;
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        if (dashed) ctx.setLineDash([15, 12]);
        points.forEach((pos, idx) => {
            const p = project(pos);
            idx ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y);
        });
        ctx.stroke();
        ctx.restore();
    }

    function drawMap() {
        hitTargets = [];
        ctx.clearRect(0, 0, 1000, 1000);
        ctx.fillStyle = themeColor('--map-background');
        ctx.fillRect(0, 0, 1000, 1000);

        const cal = currentStore().calibration || {};
        const products = [...model.values()].filter(p => p.location);
        const pending = (session?.events || []).filter(e => e.location && boundaryWeight(e.location) > 0);
        const pos = usablePosition();

        const locations = [
            ...products.map(p => p.location),
            ...Object.values(cal),
            ...pending.map(e => e.location)
        ];
        if (!locations.length && pos) locations.push(pos);

        if (!locations.length) {
            ctx.textAlign = 'center';
            ctx.fillStyle = themeColor('--primary');
            ctx.font = 'bold 40px -apple-system, sans-serif';
            ctx.fillText('Your map starts here', 500, 420);
            ctx.fillStyle = themeColor('--muted');
            ctx.font = '27px -apple-system, sans-serif';
            ctx.fillText('Tap Start Shopping and check off items.', 500, 490);
            ctx.fillText('Grocery Gang will learn their locations.', 500, 540);
            return;
        }

        const { project, scale, bounds } = createProjection(locations);

        if (bounds) {
            ctx.fillStyle = themeColor('--map-store');
            ctx.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
        }

        let gridMeters = 10;
        if (scale * gridMeters < 55) gridMeters = 20;
        if (scale * gridMeters > 250) gridMeters = 5;
        const spacing = Math.max(5, scale * gridMeters);
        const gx = ((500 + panX) % spacing + spacing) % spacing;
        const gy = ((500 + panY) % spacing + spacing) % spacing;

        ctx.strokeStyle = themeColor('--map-grid');
        ctx.lineWidth = 1.5;
        for (let x = gx; x < 1000; x += spacing) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 1000); ctx.stroke(); }
        for (let y = gy; y < 1000; y += spacing) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(1000, y); ctx.stroke(); }

        if (bounds) {
            ctx.strokeStyle = themeColor('--map-outline');
            ctx.lineWidth = 5;
            ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
        }

        ctx.font = '23px -apple-system, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = themeColor('--muted');
        ctx.fillText(bounds ? '↑ Back of store' : '↑ North', 18, 36);
        ctx.fillText(gridMeters + 'm grid', 18, 978);

        const activeKeys = new Set(state.items.filter(i => !i.completed).map(i => normalize(i.name)));
        const selected = model.get(selectedKey);
        const visible = products.filter(p =>
            mapMode === 'all' || mapMode === 'heat' || activeKeys.has(p.key) || p.key === selectedKey
        );

        if (mapMode === 'heat' || selected) {
            for (const product of (selected ? [selected] : visible)) {
                if (!product.location) continue;
                for (const s of product.location.samples) {
                    const p = project(s.location);
                    const radius = clamp(scale * Math.max(6, s.location.accuracy), 35, 350);
                    drawHeat(p.x, p.y, radius, 0.34 * recency(s.checkedAt) * boundaryWeight(s.location));
                }
            }
        }

        if (mapMode === 'routes') {
            for (const trip of storeTrips.slice(0, 15)) {
                const pts = (trip.events || []).filter(e => e.location && boundaryWeight(e.location) > 0).map(e => e.location);
                drawRoute(pts, project, 'rgba(95,150,110,0.25)', 5, false);
            }
            const suggested = smartRoute().filter(e => e.product?.location).map(e => e.product.location);
            if (pos) suggested.unshift(pos);
            else if (cal.entrance) suggested.unshift(cal.entrance);
            if (cal.checkout) suggested.push(cal.checkout);
            drawRoute(suggested, project, '#1976d2', 7, true);
        }

        for (const ev of pending) {
            const p = project(ev.location);
            circle(p.x, p.y, 14, '#ffffff');
            circle(p.x, p.y, 8, '#90ad94');
        }

        visible.sort((a, b) => Number(a.key === selectedKey) - Number(b.key === selectedKey));
        const labelPositions = [];

        for (const product of visible) {
            const p = project(product.location);
            const chosen = product.key === selectedKey;
            const color = chosen ? '#ed7200' : '#309444';
            const radius = chosen ? 19 : 12;

            if (mapMode !== 'heat' || chosen) {
                circle(p.x, p.y, radius + 4, '#ffffff');
                circle(p.x, p.y, radius, color);
            }
            hitTargets.push({ x: p.x, y: p.y, key: product.key });

            const collision = labelPositions.some(o => Math.abs(o.x - p.x) < 195 && Math.abs(o.y - p.y) < 55);
            if (chosen || (mapMode !== 'heat' && !collision && p.x > -20 && p.x < 1020 && p.y > 30 && p.y < 1000)) {
                const label = product.name.length > 20 ? product.name.slice(0, 18) + '…' : product.name;
                drawLabel(label, p.x, p.y - 25, color);
                labelPositions.push(p);
            }
        }

        if (cal.entrance) {
            const p = project(cal.entrance);
            circle(p.x, p.y, 14, '#ffffff');
            circle(p.x, p.y, 9, '#607d8b');
            drawLabel('🚪 Entrance', p.x, p.y + 43, '#64849a');
        }
        if (cal.checkout) {
            const p = project(cal.checkout);
            circle(p.x, p.y, 14, '#ffffff');
            circle(p.x, p.y, 9, '#9c49b8');
            drawLabel('🛒 Checkout', p.x, p.y - 26, '#ab57bd');
        }
        if (pos) {
            const p = project(pos);
            circle(p.x, p.y, pos.accuracy * scale, 'rgba(33,150,243,0.15)');
            circle(p.x, p.y, 22, '#ffffff');
            circle(p.x, p.y, 15, '#1976d2');
            drawLabel('You', p.x, p.y - 33, '#1976d2');
        }
    }

    /* =======================================================
       GPS MAP INTERACTION & SEARCH
       ======================================================= */

    function resetMap() {
        zoom = 1; panX = 0; panY = 0; selectedKey = null;
        $('map-search').value = '';
        $('search-results').replaceChildren();
    }

    $('zoom-in').onclick = () => { zoom = clamp(zoom * 1.35, 0.35, 10); drawMap(); };
    $('zoom-out').onclick = () => { zoom = clamp(zoom / 1.35, 0.35, 10); drawMap(); };
    $('reset-map').onclick = () => { resetMap(); renderMap(); };

    const pointers = new Map();
    let dragStart = null, pinchDistance = null, moved = false;

    function canvasPoint(event) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: (event.clientX - rect.left) * 1000 / rect.width,
            y: (event.clientY - rect.top) * 1000 / rect.height
        };
    }

    canvas.addEventListener('pointerdown', e => {
        canvas.setPointerCapture(e.pointerId);
        const pt = canvasPoint(e);
        pointers.set(e.pointerId, pt);
        if (pointers.size === 1) {
            moved = false;
            dragStart = { ...pt, panX, panY };
        } else {
            moved = true; dragStart = null;
            const [a, b] = [...pointers.values()];
            pinchDistance = Math.hypot(a.x - b.x, a.y - b.y);
        }
    });

    canvas.addEventListener('pointermove', e => {
        if (!pointers.has(e.pointerId)) return;
        const pt = canvasPoint(e);
        pointers.set(e.pointerId, pt);
        if (pointers.size >= 2) {
            const [a, b] = [...pointers.values()];
            const nextDist = Math.hypot(a.x - b.x, a.y - b.y);
            if (pinchDistance > 0) zoom = clamp(zoom * nextDist / pinchDistance, 0.35, 10);
            pinchDistance = nextDist;
            moved = true;
            drawMap();
        } else if (dragStart) {
            const dx = pt.x - dragStart.x, dy = pt.y - dragStart.y;
            if (Math.hypot(dx, dy) > 12) moved = true;
            if (moved) { panX = dragStart.panX + dx; panY = dragStart.panY + dy; drawMap(); }
        }
    });

    canvas.addEventListener('pointerup', e => {
        const pt = canvasPoint(e);
        pointers.delete(e.pointerId);
        if (!moved && !pointers.size) {
            const matching = hitTargets
                .map(t => ({ ...t, dist: Math.hypot(t.x - pt.x, t.y - pt.y) }))
                .filter(t => t.dist < 45)
                .sort((a, b) => a.dist - b.dist);
            if (matching.length) {
                selectProduct(matching[0].key, false);
            } else {
                selectedKey = null;
                $('map-search').value = '';
                renderMap();
            }
        }
        dragStart = null; pinchDistance = null;
    });

    canvas.addEventListener('pointercancel', e => {
        pointers.delete(e.pointerId);
        dragStart = null; pinchDistance = null; moved = true;
    });

    function selectProduct(key, reset = true) {
        const product = model.get(key);
        if (!product) return;
        selectedKey = key;
        $('map-search').value = product.name;
        $('search-results').replaceChildren();
        if (reset) { zoom = 1; panX = 0; panY = 0; }
        renderMap();
    }

    $('map-search').oninput = event => {
        const q = event.target.value.trim().toLowerCase();
        const results = $('search-results');
        results.replaceChildren();
        if (!q) { selectedKey = null; renderMap(); return; }

        const matches = [...model.values()]
            .filter(p => p.name.toLowerCase().includes(q) || p.key.includes(q))
            .sort((a, b) => b.trips.size - a.trips.size)
            .slice(0, 15);

        matches.forEach(p => results.appendChild(btn(p.name, () => selectProduct(p.key), 'chip')));
        if (!matches.length) results.appendChild(el('div', 'muted', 'No matching learned products yet.'));
    };

    function renderSelectedProduct() {
        const container = $('selected-product');
        container.replaceChildren();
        const product = model.get(selectedKey);
        if (!product) return;

        const detail = el('div', 'detail-box');
        detail.append(
            el('strong', '', product.name),
            el('div', '', `Observed on ${product.trips.size} trip(s)`)
        );

        if (product.location) {
            const loc = product.location;
            detail.append(
                el('div', '', `Location confidence: ${loc.confidence}`),
                el('div', 'muted', `${loc.count} readings · ${Math.round(loc.spread)}m spread · GPS ±${Math.round(loc.accuracy)}m`)
            );
            if (geometry?.valid) {
                const pt = geometry.local(loc);
                const x = pt.x / geometry.width + 0.5, y = pt.y / geometry.depth + 0.5;
                const h = x < 0.33 ? 'left' : x > 0.67 ? 'right' : 'center';
                const v = y < 0.33 ? 'front' : y > 0.67 ? 'back' : 'middle';
                detail.appendChild(el('div', '', `Estimated area: ${v} ${h}`));
            }
        } else {
            detail.appendChild(el('div', 'muted', 'Still learning this product’s GPS location.'));
        }

        detail.appendChild(el('div', 'muted', 'Last purchased: ' + dateLabel(product.lastPurchased)));

        const related = relatedProducts(product).slice(0, 6);
        if (related.length) {
            detail.appendChild(el('div', 'subtitle', 'Usually picked up near'));
            related.forEach(e => detail.appendChild(btn(e.product.name, () => selectProduct(e.product.key), 'chip')));
        }

        const listed = state.items.some(i => !i.completed && normalize(i.name) === product.key);
        if (!listed) detail.appendChild(btn('+ Add to grocery list', () => addItem(product.name), 'btn primary full'));

        detail.appendChild(btn('Clear selection', () => {
            selectedKey = null;
            $('map-search').value = '';
            renderMap();
        }, 'btn secondary full'));

        container.appendChild(detail);
    }

    function renderSuggestions() {
        const container = $('map-suggestions');
        container.replaceChildren();

        const route = smartRoute();
        const nearby = route.filter(e => e.nearbyDistance <= SETTINGS.nearbyMeters);
        const lastEvent = session?.events.at(-1);
        const lastProduct = lastEvent ? model.get(normalize(lastEvent.key || lastEvent.name)) : null;
        const shown = new Set(nearby.map(e => e.item.id));

        const associated = route.filter(e =>
            !shown.has(e.item.id) && lastProduct?.associations.has(normalize(e.item.name))
        ).slice(0, 5);
        associated.forEach(e => shown.add(e.item.id));

        const next = route.filter(e => !shown.has(e.item.id)).slice(0, 5);

        function section(title, entries, describe) {
            if (!entries.length) return;
            const panel = el('div', 'panel');
            panel.appendChild(el('div', 'subtitle', title));
            entries.forEach(e => panel.appendChild(productRow(e.item, { note: describe(e), edit: false, find: true })));
            container.appendChild(panel);
        }

        section('📍 Possibly nearby', nearby, e => `~${Math.round(e.nearbyDistance)}m away · ${e.product?.location?.confidence || 'Low'} confidence`);
        section('Often picked up together', associated, () => 'Historically near ' + lastEvent.name);
        section('Up next', next, e => (e.product ? 'Based on your shopping history' : 'Still learning this item'));

        const unlearned = route.filter(e => !e.product?.location);
        if (unlearned.length) {
            const panel = el('div', 'panel');
            panel.append(
                el('div', 'subtitle', `Still learning · ${unlearned.length}`),
                el('div', 'muted', 'Check these off while shopping to teach Grocery Gang their locations.')
            );
            unlearned.forEach(e => panel.appendChild(el('span', 'chip', e.item.name)));
            container.appendChild(panel);
        }
    }

    function renderMap() {
        document.querySelectorAll('[data-map-mode]').forEach(b => {
            b.classList.toggle('active', b.dataset.mapMode === mapMode);
        });

        const descriptions = {
            list: 'Estimated locations of items remaining on your list.',
            all: 'All products with learned GPS locations. Tap a dot for details.',
            heat: 'Historical checkoff density. Search for a product to isolate it.',
            routes: 'Faint lines show past checkoff order. The dashed line suggests your remaining route.'
        };
        $('map-description').textContent = descriptions[mapMode] || '';

        const located = [...model.values()].filter(p => p.location).length;
        $('learning-stats').replaceChildren(
            stat(storeTrips.length, 'Learned trips'),
            stat(model.size, 'Products'),
            stat(located, 'Locations')
        );

        renderSelectedProduct();
        renderCalibration();
        if (currentView === 'map') {
            drawMap();
            renderSuggestions();
        }
    }

    /* =======================================================
       HISTORY VIEW
       ======================================================= */

    function renderHistory() {
        const total = state.trips.reduce((s, t) => s + (t.items?.length || 0), 0);
        const avg = state.trips.length ? (total / state.trips.length).toFixed(1) : '0';

        $('history-stats').replaceChildren(
            stat(state.trips.length, 'Total trips'),
            stat(total, 'Items purchased'),
            stat(avg, 'Items per trip')
        );

        const container = $('history-content');
        container.replaceChildren();

        if (!state.trips.length) {
            container.appendChild(el('div', 'empty-state', 'Complete a grocery trip to start tracking history.'));
            return;
        }

        const groups = new Map();
        const history = [...state.trips].sort((a, b) => new Date(b.date) - new Date(a.date));
        for (const trip of history) {
            const date = dateLabel(trip.date);
            if (!groups.has(date)) groups.set(date, []);
            groups.get(date).push(trip);
        }

        for (const [date, trips] of groups) {
            const group = el('div', 'history-group');
            group.appendChild(el('h3', 'history-date', `${date} · ${trips.length} trip${trips.length === 1 ? '' : 's'}`));

            for (const trip of trips) {
                const card = el('details', 'trip-card');
                const storeName = trip.storeName ? ` · ${trip.storeName}` : '';
                const itemsList = Array.isArray(trip.items) ? [...trip.items] : [];
                card.appendChild(el('summary', '', `${timeLabel(trip.date)}${storeName} · ${itemsList.length} items`));

                if (itemsList.length && itemsList.every(i => i.checkedAt)) {
                    itemsList.sort((a, b) => a.checkedAt - b.checkedAt);
                }
                for (const item of itemsList) {
                    const row = el('div', 'trip-item');
                    row.append(el('span', '', item.name), el('span', 'trip-category', item.section || 'Other'));
                    card.appendChild(row);
                }
                group.appendChild(card);
            }
            container.appendChild(group);
        }
    }

    async function removeLearningTrip(id) {
        if (!confirm('Remove this trip from the learning model? Your regular trip history stays intact.')) return;
        if (LEARNING_CLOUD && firebaseReady && learningCollection) {
            learningCollection.doc(id).set({ deleted: true, deletedAt: Date.now() }).catch(() => {});
        }
        learnedTrips = learnedTrips.filter(t => t.id !== id);
        saveLearning();
        rebuildLearning();
        toast('Learning trip removed.');
    }

    /* =======================================================
       STATUS, RENDERING & NAVIGATION
       ======================================================= */

    function renderShoppingStatus() {
        const status = $('shopping-status');
        const toggle = $('shopping-toggle');
        status.className = 'shopping-status';

        let message = '';
        if (session?.active) {
            toggle.textContent = 'Ⅱ Pause Shopping';
            toggle.className = 'btn warning full';
            const pos = usablePosition();
            if (pos) {
                message = `🟢 Learning · GPS ±${Math.round(pos.accuracy)}m`;
                status.classList.add('good');
            } else if (latestPosition) {
                message = `🟠 Learning order · GPS weak (±${Math.round(latestPosition.accuracy)}m)`;
                status.classList.add('caution');
            } else {
                message = '🟢 Learning · ' + (gpsMessage || 'Waiting for GPS…');
            }
            message += ` · ${session.events.length} recorded`;
        } else if (session) {
            toggle.textContent = '▶ Resume Shopping';
            toggle.className = 'btn primary full';
            message = `Paused · ${session.events.length} observations saved`;
        } else {
            toggle.textContent = '🛒 Start Shopping';
            toggle.className = 'btn primary full';
            message = `${storeTrips.length} learned trips · ${model.size} familiar products`;
        }

        message += LEARNING_CLOUD ? ` · ${learningSyncMessage || 'Shared learning'}` : ' · Local learning';
        if (isNtfyMuted()) message += ' · 🔕 Muted';
        status.textContent = message;

        $('store-select').disabled = Boolean(session);
        $('add-store').disabled = Boolean(session);
        $('session-options').classList.toggle('hidden', !session || session.active);
        $('complete-trip-btn').classList.toggle(
            'hidden',
            currentView === 'history' || currentView === 'admin' || !state.items.some(i => i.completed)
        );
    }

    function renderAll() {
        renderShoppingStatus();
        document.querySelectorAll('[data-list-mode]').forEach(b => {
            b.classList.toggle('active', b.dataset.listMode === listMode);
        });
        if (currentView === 'list') renderList();
        if (currentView === 'history') renderHistory();
        if (currentView === 'map') renderMap();
        if (currentView === 'admin') notifyAdmin('render');
    }

    function switchView(view) {
        const previous = currentView;
        if (view !== 'admin') lastNonAdminView = view;
        currentView = view;

        if (view !== 'admin') $('view-select').value = view;
        document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
        $('admin-toggle').classList.toggle('active', view === 'admin');

        for (const name of ['list', 'map', 'history', 'admin']) {
            $(name + '-view').classList.toggle('hidden', name !== view);
        }

        const hideTopPanels = view === 'history' || view === 'admin';
        $('shopping-panel').classList.toggle('hidden', hideTopPanels);
        $('input-panel').classList.toggle('hidden', hideTopPanels);
        $('list-modes').classList.toggle('hidden', view !== 'list');

        if (previous === 'admin' && view !== 'admin') notifyAdmin('leaveAdmin');
        if (view === 'admin') notifyAdmin('enterAdmin');
        renderAll();
    }

    document.querySelectorAll('[data-view]').forEach(b => { b.onclick = () => switchView(b.dataset.view); });
    $('view-select').onchange = e => switchView(e.target.value);

    $('admin-toggle').onclick = () => {
        switchView(currentView === 'admin' ? lastNonAdminView : 'admin');
    };
    $('open-admin-from-history').onclick = () => switchView('admin');
    $('admin-back-btn').onclick = () => switchView(lastNonAdminView);

    document.querySelectorAll('[data-list-mode]').forEach(b => {
        b.onclick = () => {
            listMode = b.dataset.listMode;
            save(PREFIX + 'listMode', listMode);
            renderAll();
        };
    });

    document.querySelectorAll('[data-map-mode]').forEach(b => {
        b.onclick = () => {
            mapMode = b.dataset.mapMode;
            save(PREFIX + 'mapMode', mapMode);
            renderMap();
        };
    });

    $('dark-mode-toggle').onclick = () => {
        const enabled = document.documentElement.classList.toggle('dark-theme');
        localStorage.setItem('darkMode', String(enabled));
        if (currentView === 'map') renderMap();
    };
    if (localStorage.getItem('darkMode') === 'true') document.documentElement.classList.add('dark-theme');

    /* =======================================================
       ORIGINAL v1 MASCOTS
       ======================================================= */

    function drawTortellini(c) {
        const S = 3;
        const set = (x, y, col) => { c.fillStyle = col; c.fillRect(x * S, y * S, S, S); };
        const g = '#e5a520', d = '#c48a0e', e = '#333', w = '#fff';
        for (let y = 0; y < 30; y++) {
            for (let x = 0; x < 30; x++) {
                const dist = (x - 15) ** 2 + (y - 13) ** 2;
                if (dist < 130 && dist > 20) set(x, y, (x + y) % 4 === 0 ? d : g);
            }
        }
        set(11, 10, e); set(12, 10, e); set(11, 11, e);
        set(18, 10, e); set(19, 10, e); set(19, 11, e);
        set(11, 9, w); set(18, 9, w);
        set(13, 17, e); set(14, 18, e); set(15, 18, e); set(16, 17, e);
        for (let i = 0; i < 7; i++) set(i + 1, 27 - i, w);
        for (let i = 0; i < 6; i++) set(i + 2, 27 - i, w);
        set(0, 27, w); set(1, 26, w);
        for (let i = 0; i < 6; i++) set(i + 23, 27 - i, w);
        for (let i = 0; i < 5; i++) set(i + 24, 27 - i, w);
    }

    function drawIceCream(c) {
        const S = 3;
        const set = (x, y, col) => { c.fillStyle = col; c.fillRect(x * S, y * S, S, S); };
        const p = '#f0a0c0', dp = '#d080a0', br = '#b07a4a', dbr = '#8a5e30', e = '#333', w = '#fff', r = '#e03030';
        for (let y = 0; y < 30; y++) {
            for (let x = 0; x < 30; x++) {
                if ((x - 15) ** 2 + (y - 9) ** 2 < 100) set(x, y, (x + y) % 3 === 0 ? dp : p);
                if (x > 8 && x < 22 && y > 17 && y < 28 && (x - 15) * 2.5 + 26 > y && -(x - 15) * 2.5 + 26 > y) {
                    set(x, y, (x + y) % 2 === 0 ? dbr : br);
                }
            }
        }
        set(11, 7, e); set(12, 7, e); set(11, 8, e);
        set(18, 7, e); set(19, 7, e); set(19, 8, e);
        set(11, 6, w); set(18, 6, w);
        set(13, 13, r); set(14, 12, r); set(15, 12, r); set(16, 13, r);
        set(13, 14, r); set(14, 14, r); set(15, 14, r); set(16, 14, r);
        set(14, 11, r); set(15, 11, r);
        set(13, 10, w); set(14, 10, w); set(15, 10, w); set(16, 10, w);
        for (let i = 0; i < 7; i++) set(i + 23, i + 2, w);
        for (let i = 0; i < 6; i++) set(i + 23, i + 3, w);
        set(29, 2, w); set(28, 3, w);
    }

    /* =======================================================
       PUBLIC BRIDGE FOR grocery-admin.js
       ======================================================= */

    window.GroceryGangAPI = {
        PREFIX,
        CONFIG,
        DEFAULT_SETTINGS,
        CATEGORIES,
        OTHER,
        LEARNING_CLOUD,

        $, el, btn, read, save, uid, toast, notify, downloadJson,
        dateLabel, timeLabel, rawNormalize, normalize, cleanName, categoryFor,

        getState: () => state,
        getConfirmedState: () => confirmedState,
        getPendingOps: () => pendingOps,
        clearPendingOps: () => {
            pendingOps = [];
            savePendingOps();
            state = computeState();
            saveState();
            report('');
            renderAll();
            notifyAdmin('queue');
        },
        flushPendingOps,
        queueOp,
        normalizeState,

        getStores: () => stores,
        getStoreId: () => storeId,
        currentStore,
        selectStoreById,
        addStoreByName,
        updateStore,
        deleteStoreById,
        setStores: next => { stores = next; saveStores(); refreshStoreSelector(); rebuildLearning(); },

        getLearnedTrips: () => learnedTrips,
        setLearnedTrips: next => { learnedTrips = next; saveLearning(); rebuildLearning(); },
        removeLearningTrip,

        getAliases: () => aliases,
        setAliases: next => { aliases = next; saveAliases(); rebuildLearning(); },

        getSettings: () => SETTINGS,
        updateTuning: patch => {
            Object.assign(SETTINGS, patch);
            const overrides = {};
            for (const key of Object.keys(DEFAULT_SETTINGS)) {
                if (SETTINGS[key] !== DEFAULT_SETTINGS[key]) overrides[key] = SETTINGS[key];
            }
            save(PREFIX + 'tuning', overrides);
            rebuildLearning();
        },
        resetTuning: () => {
            Object.assign(SETTINGS, DEFAULT_SETTINGS);
            save(PREFIX + 'tuning', {});
            rebuildLearning();
        },

        POINTS,
        makeManualCalibrationPoint,
        computeStoreGeometry,
        resetMap,

        getModel: () => model,
        getGeometry: () => geometry,
        getSession: () => session,
        getFirebase: () => ({
            ready: firebaseReady,
            db,
            syncDoc,
            backupsCollection,
            learningCollection,
            storeCollection
        }),

        switchView,
        renderAll,
        rebuildLearning,
        renderShoppingStatus,
        onAdminEvent: fn => adminListeners.add(fn)
    };

    /* =======================================================
       STARTUP
       ======================================================= */

    drawTortellini($('tortellini').getContext('2d'));
    drawIceCream($('ice-cream').getContext('2d'));
    refreshStoreSelector();
    buildModel();
    switchView('list');
    initializeFirebase();
    if (session?.active) startGPS();
})();
