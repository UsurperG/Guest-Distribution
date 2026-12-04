// SPDX-License-Identifier: GPL-3.0-only
var GuestDistribution = (function () {
    "use strict";
    var VERSION = "1.0.1", LIMIT = 8, RECENT_TILES = 5, LOOK_AHEAD = 8, OBSERVE_INTERVAL = 2;
    var DELTAS = [[-1, 0], [0, 1], [1, 0], [0, -1]];
    // Calculate slope height under the guest and at each connected edge using the game's coordinate rules.
    function pathHeight(base, slope, x, y) {
        if (slope === null || slope === undefined) return base;
        var values = [31 - (x & 31), y & 31, x & 31, 31 - (y & 31)];
        return base + Math.floor(values[slope] / 2);
    }
    function edgeHeight(base, slope, direction) {
        if (slope === null || slope === undefined) return base;
        if (direction === slope) return base + 16;
        return direction === ((slope + 2) & 3) ? base : null;
    }

    // Keep bounded transport guidance records and exclude ordinary passengers from plugin results.
    function createTransportLog(storage, info) {
        if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") return null;
        var KEY = "guestDistribution.transportUsage", data, session, nextTrip = 0;
        var clock = 0, lastWrite = 0, dirty = false;
        function stamp() { return new Date().toISOString(); }
        function flush() {
            if (!dirty) return;
            session.updatedAt = stamp();
            try { storage.set(KEY, data); dirty = false; lastWrite = clock; } catch (error) { lastWrite = clock; }
        }
        function startSession(reason) {
            var previous;
            try { previous = storage.get(KEY); } catch (error) {}
            var sessions = previous && previous.schema === 1 && Array.isArray(previous.sessions) ? previous.sessions.slice(0, 2) : [];
            var number = previous && previous.schema === 1 && isFinite(previous.nextSession) ? previous.nextSession + 1 : 1;
            session = { id: number, startedAt: stamp(), startedTick: clock, reason: reason, park: info ? info() : {}, enabled: true,
                elapsedTicks: 0, routingActions: { ignored: {}, refreshed: {}, fullResets: {} },
                totals: { selected: 0, boardingApproach: 0, boarded: 0, alighted: 0,
                    continued: 0, arrived: 0, cancelled: 0 }, trips: [], events: [] };
            data = { schema: 1, pluginVersion: VERSION, nextSession: number, sessions: [session].concat(sessions) };
            nextTrip = 0; dirty = true; flush();
        }
        function event(trip, type, detail) {
            if (!trip) return;
            var item = { trip: trip.id, guest: trip.guest, transportRide: trip.transportRide,
                destinationRide: trip.destinationRide, event: type, tick: clock };
            if (detail) Object.keys(detail).forEach(function (k) { item[k] = detail[k]; });
            session.totals[type]++;
            trip.status = type; trip.updatedTick = clock;
            if (type === "boardingApproach") trip.boardingTick = clock;
            if (type === "boarded") { trip.boardedTick = clock; trip.car = detail.car; trip.boardedStation = detail.station; }
            if (type === "alighted") { trip.alightedTick = clock; trip.actualExitStation = detail.station; trip.alightedAt = detail.position; }
            if (type === "continued") trip.continuedTick = clock;
            if (type === "arrived") trip.arrivedTick = clock;
            if (type === "cancelled") { trip.reason = detail.reason; if (detail.trigger) trip.trigger = detail.trigger; }
            session.events.push(item);
            if (session.events.length > 256) session.events.shift();
            dirty = true;
        }
        function start(detail) {
            var id = ++nextTrip, trip = { id: id, selectedTick: clock, guidedSteps: 0, redirectedSteps: 0 };
            Object.keys(detail).forEach(function (k) { trip[k] = detail[k]; });
            session.trips.push(trip);
            if (session.trips.length > 128) session.trips.shift();
            event(trip, "selected");
            return trip;
        }
        function guided(trip, changed) {
            if (trip) { trip.guidedSteps++; if (changed) trip.redirectedSteps++; dirty = true; }
        }
        function tick() {
            clock++; session.elapsedTicks++;
            if (clock % 400 === 0) dirty = true;
            if (clock - lastWrite >= 200) flush();
        }
        function enabled(value) { session.enabled = value; dirty = true; flush(); }
        function action(kind, name) {
            var counts = session.routingActions[kind];
            counts[name] = (counts[name] || 0) + 1; dirty = true;
        }
        startSession("park_opened");
        return { start: start, event: event, guided: guided, tick: tick,
            flush: function () { dirty = true; flush(); }, enabled: enabled, action: action,
            newSession: function () { flush(); startSession("map_changed"); } };
    }

    // Relax ride preferences only near the transport entrance and save the original values for recovery.
    function createTransportAccess(gameMap, gameContext, changes) {
        var KEY = "transportPreferences", entries = {}, refs = {}, storage = null, now = 0;
        var relaxed = { minIntensity: 0, maxIntensity: 15, nauseaTolerance: 3 };
        function guest(id) { return typeof gameMap.getEntity === "function" ? gameMap.getEntity(Number(id)) : null; }
        function value(g, k) { return changes ? changes.get(g, k) : g[k]; }
        function assign(g, k, v) { if (changes) changes.set(g, k, v); else g[k] = v; }
        function matches(g, e) { return g && g.type === "guest"
            && (e.networkIdentity === g.id || (g.name || null) === e.name); }
        function write() { if (storage) storage.set(KEY, { schema: 1, guests: entries }); }
        function restore(id) {
            var e = entries[id], g = refs[id] || guest(id);
            if (!e) return;
            var samePlace = refs[id] && g && g.type === "guest" && g.id === Number(id)
                && ((Math.floor(g.x / 32) === e.from.x && Math.floor(g.y / 32) === e.from.y)
                    || (Math.floor(g.x / 32) === e.target.x && Math.floor(g.y / 32) === e.target.y));
            if ((matches(g, e) || samePlace) && e.values) Object.keys(relaxed).forEach(function (k) {
                // Restore only values written by this feature, preserving changes made by other features.
                if (value(g, k) === relaxed[k] && isFinite(e.values[k])) assign(g, k, e.values[k]);
            });
            delete entries[id]; delete refs[id];
            try { write(); } catch (error) {}
        }
        function restoreAll() { Object.keys(entries).forEach(restore); }
        function load() {
            // After a map change, never use old guest IDs to modify guests in the new park.
            entries = {}; refs = {}; storage = null;
            if (!gameContext || typeof gameContext.getParkStorage !== "function") return;
            try {
                storage = gameContext.getParkStorage("Guest Distribution");
                var saved = storage.get(KEY);
                if (saved && saved.schema === 1 && saved.guests) {
                    entries = saved.guests; restoreAll();
                }
            } catch (error) { storage = null; }
        }
        function begin(g, from, target, ride, station) {
            if (entries[g.id]) return true;
            if (gameContext && typeof gameContext.getParkStorage === "function" && !storage) return false;
            if (!g.isInPark || g.getFlag("leavingPark") || g.getFlag("positionFrozen") || g.getFlag("animationFrozen")) return false;
            var values = {};
            for (var k in relaxed) { if (!isFinite(value(g, k))) return false; values[k] = value(g, k); }
            entries[g.id] = { name: g.name || null, values: values, from: from, target: target,
                ride: ride, station: station, expires: now + 80 };
            // Default guest names vary by language, so include the entity ID in shared recovery records.
            if (changes) entries[g.id].networkIdentity = g.id;
            refs[g.id] = g;
            try {
                write();
                Object.keys(relaxed).forEach(function (k) { assign(g, k, relaxed[k]); });
            } catch (error) { restore(g.id); return false; }
            return true;
        }
        function tick(elapsed) {
            now += elapsed || 1;
            Object.keys(entries).forEach(function (id) {
                var e = entries[id], g = refs[id] || guest(id);
                if (!matches(g, e) || !g.isInPark || g.getFlag("leavingPark") || g.getFlag("positionFrozen")
                    || g.getFlag("animationFrozen") || now >= e.expires
                    || Math.floor(g.x / 32) !== e.from.x || Math.floor(g.y / 32) !== e.from.y
                    || Math.abs(g.z - pathHeight(e.from.z, e.from.slope, g.x, g.y)) > 2
                    || Math.floor(g.destination.x / 32) !== e.target.x || Math.floor(g.destination.y / 32) !== e.target.y) restore(id);
            });
        }
        load();
        return { begin: begin, restore: restore, restoreAll: restoreAll, changeMap: load, tick: tick,
            active: function (id) { return !!entries[id]; },
            original: function (g) {
                if (entries[g.id]) return entries[g.id].values;
                if (!changes) return g;
                var values = {}; Object.keys(relaxed).forEach(function (k) { values[k] = value(g, k); });
                return values;
            } };
    }

    // Share active ownership only in memory, keeping per-guest state out of saves and settings.
    function createMovementControl(gameContext) {
        var state = { claims: {}, lastTick: -1 }, owner = { held: {}, lost: {} }, localTick = 0;
        var storage = null, sharedHolder = null;
        try { storage = gameContext && gameContext.sharedStorage; } catch (error) {}
        function connect() {
            if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function"
                || typeof storage.getAll !== "function") return;
            try {
                var holder = storage.getAll("guestMovementControl");
                if (holder === sharedHolder) return;
                if (storage.get("guestMovementControl.protocol") !== 1) {
                    storage.set("guestMovementControl.protocol", 1);
                    holder = storage.getAll("guestMovementControl");
                }
                if (!holder.runtime) Object.defineProperty(holder, "runtime", {
                    value: { claims: {}, lastTick: -1 }, enumerable: false, configurable: true });
                if (storage.getAll("guestMovementControl") !== holder) return;
                // If shared storage is reloaded, release routes from the old session before joining the new runtime.
                if (state !== holder.runtime) {
                    Object.keys(owner.held).forEach(function (id) { remove(id, true); });
                    state = holder.runtime;
                }
                sharedHolder = holder;
            } catch (error) {}
        }
        function time() {
            var value = typeof date !== "undefined" ? date.ticksElapsed : null;
            return typeof value === "number" && isFinite(value) ? value : localTick;
        }
        function remove(id, lost) {
            var current = state.claims[id];
            if (!current) return;
            delete current.owner.held[id];
            if (lost) current.owner.lost[id] = true;
            delete state.claims[id];
        }
        function read(id) {
            var current = state.claims[id];
            if (!current) return null;
            var at = time();
            if (current && (current.until <= at || at < current.at)) { remove(id, true); return null; }
            return current;
        }
        // Lower priorities yield and notify the previous owner so it cannot reapply an obsolete route.
        function claim(id, priority) {
            var current = read(id), at = time();
            if (current && current.owner !== owner && current.priority >= priority) return false;
            if (current && current.owner !== owner) remove(id, true);
            state.claims[id] = { owner: owner, priority: priority, at: at, until: at + 80 };
            owner.held[id] = true;
            return true;
        }
        function release(id) {
            var current = state.claims[id];
            if (current && current.owner === owner) remove(id, false);
        }
        // Expire ownership after two seconds of game ticks without renewal; renew active claims in memory each tick.
        function tick(live) {
            localTick++;
            connect();
            var at = time();
            if (at < state.lastTick) Object.keys(state.claims).forEach(function (id) { remove(id, true); });
            state.lastTick = at;
            Object.keys(owner.held).forEach(function (id) {
                var current = read(id);
                if (current && current.owner === owner) { current.at = at; current.until = at + 80; }
            });
            if (live) Object.keys(state.claims).forEach(function (id) {
                if (!live[id]) remove(id, true); else read(id);
            });
        }
        connect();
        return { claim: claim, release: release, tick: tick,
            external: function (id) { var current = read(id); return current && current.owner !== owner ? current : null; },
            // Identify the owner's own countdown correction for one tick to distinguish it from a new native goal.
            noteCountdown: function (id, from, to) {
                var current = read(id);
                if (current && current.owner === owner && to > from)
                    current.countdown = { from: from, to: to, at: time() };
            },
            isCountdownAdjustment: function (id, from, to) {
                var current = read(id), change = current && current.owner !== owner && current.countdown;
                return !!(change && change.to === to && from >= change.from && from - change.from <= 1
                    && time() >= change.at && time() <= change.at + 1);
            },
            takeLost: function (id) { read(id); var lost = !!owner.lost[id]; delete owner.lost[id]; return lost; },
            reset: function () {
                Object.keys(owner.held).forEach(release); owner.lost = {};
            } };
    }

    // Build auxiliary routes from public path and facility data while preserving native goals and search depth.
    function createGuidance(gameMap, pathAt, audit, access, movement, changes) {
        var now = 0, catalogue = null, fields = {}, fieldOrder = [], fieldCursor = 0;
        var geometry = {}, geometrySize = 0, goals = {}, transfers = {}, watches = {}, scan = null;
        var plans = {}, cooldowns = {}, rideCache = {}, refreshAt = 0, recoveryFields = {}, arrivalAreas = {};
        var inventoryCache = {};
        // Map game product IDs to inventory names, excluding empty containers and admission tickets.
        var shopItems = ["balloon", "toy", "map", "photo1", "umbrella", "drink", "burger", "chips", "ice_cream", "candyfloss",
            "empty_can", "rubbish", "empty_burger_box", "pizza", "voucher", "popcorn", "hot_dog", "tentacle", "hat", "toffee_apple",
            "tshirt", "doughnut", "coffee", "empty_cup", "chicken", "lemonade", "empty_box", "empty_bottle", null, null, null, null,
            "photo2", "photo3", "photo4", "pretzel", "chocolate", "iced_tea", "funnel_cake", "sunglasses", "beef_noodles",
            "fried_rice_noodles", "wonton_soup", "meatball_soup", "fruit_juice", "soybean_milk", "sujeonggwa", "sub_sandwich",
            "cookie", "empty_bowl_red", "empty_drink_carton", "empty_juice_cup", "roast_sausage", "empty_bowl_blue"];
        var foodItems = [6, 7, 8, 9, 13, 15, 16, 17, 19, 21, 24, 35, 38, 40, 41, 42, 43, 47, 48, 52];
        var drinkItems = [5, 22, 25, 36, 37, 44, 45, 46];
        var consumables = foodItems.concat(drinkItems), consumableNames = Object.create(null);
        consumables.forEach(function (item) { consumableNames[shopItems[item]] = true; });
        var queueOwners = {}, queueCounts = {}, queueCountAt = -40, queuesKnown = false;
        var goalsByRide = {}, nativeFields = {}, nativeSignals = {};
        var WORK = 48, FIELD_LIMIT = 4096, QUEUE_LIMIT = 128, GEOMETRY_LIMIT = 8192;
        function key(p) { return p.x + ":" + p.y + ":" + p.z; }
        function same(a, b) { return a && b && a.x === b.x && a.y === b.y && a.z === b.z; }

        function tile(p) { return p && isFinite(p.x) && isFinite(p.y) && isFinite(p.z)
            ? { x: Math.floor(p.x / 32), y: Math.floor(p.y / 32), z: p.z } : null; }
        function ride(id) {
            if (!Object.prototype.hasOwnProperty.call(rideCache, id)) rideCache[id] = gameMap.getRide(id);
            return rideCache[id];
        }
        function open(r, allowFull) { return r && r.status === "open"
            && !(r.flags & ((1 << 6) | (1 << 7) | (allowFull ? 0 : (1 << 9)) | (1 << 10))); }
        // In parks without money, stored prices and guest cash do not restrict admission.
        function noMoney() { return typeof park !== "undefined" && typeof park.getFlag === "function" && park.getFlag("noMoney"); }
        function fare(r) { return r && (r.type === 45 || noMoney()) ? 0
            : r && r.price && isFinite(r.price[0]) ? Math.max(0, r.price[0]) : Infinity; }
        function transport(r) { return [5, 6, 18, 43, 63].indexOf(r.type) >= 0; }
        function kind(r) {
            if (r.type === 28) return "food";
            if (r.type === 30) return "drink";
            if (r.type === 36) return "toilet";
            if (r.type === 48) return "aid";
            if (r.type === 45) return "cash";
            return r.classification === "ride" && !transport(r) ? "ride" : null;
        }

        // Reuse a guest's inventory within the current tick and refresh it on the next tick.
        function inventory(g) {
            if (!Object.prototype.hasOwnProperty.call(inventoryCache, g.id)) {
                var items = g.items, owned = null;
                if (Array.isArray(items)) {
                    owned = Object.create(null);
                    for (var i = 0; i < items.length; i++) if (items[i] && typeof items[i].type === "string") {
                        owned[items[i].type] = true;
                        if (consumableNames[items[i].type]) owned._foodOrDrink = true;
                    }
                }
                inventoryCache[g.id] = owned;
            }
            return inventoryCache[g.id];
        }
        function ownsItem(g, item) {
            var known = inventory(g);
            if (known) return !!known[item];
            if (typeof g.hasItem === "function") return g.hasItem({ type: item });
            return true;
        }
        // If inventory is unavailable, do not assume an item is missing and guide a duplicate purchase.
        function missingItem(g, item) {
            return !ownsItem(g, item);
        }
        function carriesFoodOrDrink(g) {
            var known = inventory(g);
            if (known) return !!known._foodOrDrink;
            for (var i = 0; i < consumables.length; i++) if (ownsItem(g, shopItems[consumables[i]])) return true;
            return false;
        }
        // Skip products already owned and compare the actual purchase price of primary and secondary products.
        function productFare(g, r, kind) {
            if ((kind === "food" || kind === "drink") && carriesFoodOrDrink(g)) return Infinity;
            var object = r.object, best = Infinity;
            if (!object) return best;
            var products = [object.shopItem, object.shopItemSecondary];
            var allowed = kind === "food" ? foodItems : drinkItems;
            for (var i = 0; i < products.length; i++) {
                var item = products[i];
                if (allowed.indexOf(item) < 0 || !missingItem(g, shopItems[item])) continue;
                var price = noMoney() ? 0 : r.price && r.price[i];
                if (typeof price === "number" && isFinite(price)) best = Math.min(best, Math.max(0, price));
            }
            return best;
        }

        function need(g, ignoreCash) {
            if (g.toilet >= 160) return "toilet";
            if (g.nausea >= 160) return "aid";
            if (g.thirst <= 80 && g.thirst <= g.hunger) return "drink";
            if (g.hunger <= 80) return "food";
            if (g.thirst <= 80) return "drink";
            if (!ignoreCash && !noMoney() && g.cash < 100) return "cash";
            return "ride";
        }

        function acceptable(g, goal) {
            var r = ride(goal.ride);
            if (!open(r, !!goal.native)) return false;
            if (!goal.native && (goal.kind === "food" || goal.kind === "drink"))
                return productFare(g, r, goal.kind) <= g.cash;
            if (fare(r) > g.cash) return false;
            if (goal.native) return true;
            if (goal.kind !== "ride") return true;
            // Apply the game's happiness adjustments to minimum intensity, maximum intensity, and nausea tolerance.
            var tolerances = [300, 600, 800, 1000], happiness = Math.max(0, Math.min(255, g.happiness || 0));
            var preferences = access ? access.original(g) : g;
            return r.excitement >= 0 && r.intensity >= preferences.minIntensity * 100 - happiness
                && r.intensity <= Math.min(preferences.maxIntensity * 100, 1000) + happiness
                && r.nausea >= 0 && r.nausea <= tolerances[preferences.nauseaTolerance] + happiness;
        }

        // Reuse the full guest list to share actual boarding-station queue counts once per second.
        function countQueues(guests) {
            if (!catalogue || !catalogue.ready || now - queueCountAt < 40) return;
            // Avoid extra guest coordinate reads when there are no transport queues to count.
            if (!Object.keys(queueOwners).length) { queueCounts = {}; queueCountAt = now; queuesKnown = true; return; }
            if (!guests && typeof gameMap.getAllEntities === "function") guests = gameMap.getAllEntities("guest");
            if (!guests) return;
            var counts = {}, seen = {};
            for (var i = 0; i < guests.length; i++) {
                var g = guests[i];
                if (!g || g.type !== "guest" || !g.isInPark || !isFinite(g.z) || seen[g.id]) continue;
                var owners = queueOwners[Math.floor(g.x / 32) + ":" + Math.floor(g.y / 32)] || [], owner = null;
                for (var j = 0; j < owners.length; j++) if (Math.abs(g.z - pathHeight(owners[j].z, owners[j].slope, g.x, g.y)) <= 2) {
                    if (owner) { owner = null; break; }
                    owner = owners[j];
                }
                if (!owner) continue;
                seen[g.id] = true;
                var k = owner.ride + ":" + owner.station;
                counts[k] = (counts[k] || 0) + 1;
            }
            queueCounts = counts; queueCountAt = now; queuesKnown = true;
        }
        function queueSize(hop) { return queuesKnown ? queueCounts[hop.ride + ":" + hop.board] || 0 : Infinity; }
        function score(label) { return label.distance + (label.via ? queueSize(label.via) : 0); }
        function navigator(p, queues, banners) {
            var found = pathAt(p.x, p.y, p.z, queues);
            return found ? gameMap.getPathNavigator({ x: p.x * 32, y: p.y * 32 }, found.index,
                { respectBanners: banners, includeWidePaths: true, includeQueues: queues }) : null;
        }
        function permitted(p, d, queues) {
            var nav = navigator(p, queues, true);
            return !!nav && !!(nav.permittedEdges & (1 << d));
        }

        // During reverse search, check no-entry signs on the tile from which the guest would move.
        function predecessors(p) {
            var k = key(p);
            if (Object.prototype.hasOwnProperty.call(geometry, k)) return geometry[k];
            var nav = navigator(p, false, false), result = [];
            if (nav) {
                var connected = nav.getConnectedPaths();
                for (var i = 0; i < connected.length; i++) {
                    var n = connected[i], q = tile(n.position), d = n.direction;
                    if (d === null || n.isQueue || !q
                        || q.x !== p.x + DELTAS[d][0] || q.y !== p.y + DELTAS[d][1]) continue;
                    if (permitted(q, (d + 2) & 3, false)) result.push(q);
                }
            }
            if (geometrySize < GEOMETRY_LIMIT) { geometry[k] = result; geometrySize++; }
            return result;
        }
        function structure(p, type, id) {
            if (!p || p.x <= 0 || p.y <= 0 || p.x >= gameMap.size.x - 1 || p.y >= gameMap.size.y - 1) return null;
            var t = gameMap.getTile(p.x, p.y);
            for (var i = 0; i < t.numElements; i++) {
                var e = t.getElement(i);
                if (!e.isGhost && !e.isHidden && e.type === type && e.ride === id && e.baseZ === p.z) return e;
            }
            return null;
        }
        function approach(x, y, height, direction, queues) {
            var result = null;
            for (var i = 0; i < 2; i++) {
                var z = height - i * 16, found = pathAt(x, y, z, queues);
                if (!found || edgeHeight(z, found.path.slopeDirection, direction) !== height
                    || !permitted({ x: x, y: y, z: z }, direction, queues)) continue;
                if (result) return null;
                result = { x: x, y: y, z: z, direction: direction };
            }
            return result;
        }
        function outside(position, id, queues) {
            var p = tile(position), e = structure(p, "entrance", id);
            if (!e || e.direction < 0 || e.direction > 3) return null;
            return approach(p.x - DELTAS[e.direction][0], p.y - DELTAS[e.direction][1], p.z, e.direction, queues);
        }
        function addGoal(goal, portals) {
            if (!portals.length) return;
            goal.portals = portals;
            if (open(ride(goal.ride))) {
                if (!goals[goal.kind]) goals[goal.kind] = [];
                goals[goal.kind].push(goal);
            }
            if (!goalsByRide[goal.ride]) goalsByRide[goal.ride] = [];
            goalsByRide[goal.ride].push(goal);
        }
        function trackAt(p, id, direction, type) {
            if (!p || p.x <= 0 || p.y <= 0 || p.x >= gameMap.size.x - 1 || p.y >= gameMap.size.y - 1) return null;
            var t = gameMap.getTile(p.x, p.y), found = null;
            for (var i = 0; i < t.numElements; i++) {
                var e = t.getElement(i);
                if (e.type !== "track" || e.ride !== id || e.baseZ !== p.z || e.isGhost || e.isHidden
                    || (direction !== undefined && e.direction !== direction) || (type !== undefined && e.trackType !== type)) continue;
                if (found) return null;
                found = { element: e, index: i };
            }
            return found;
        }
        // Read the actual track across multiple ticks rather than inferring order from station numbers.
        function scheduleTracks(t) {
            if (t.stops.length === 2) return;
            if (typeof gameMap.getTrackIterator !== "function") { t.failed = true; return; }
            for (var i = 0; i < t.stops.length; i++) {
                var s = t.stops[i], p = tile(t.stations[s].start), found = trackAt(p, t.ride);
                if (!found) { t.failed = true; continue; }
                var directions = t.mode === 1 ? [1] : [1, -1];
                for (var d = 0; d < directions.length; d++) {
                    var iterator = gameMap.getTrackIterator({ x: p.x * 32, y: p.y * 32 }, found.index);
                    if (!iterator) { t.failed = true; continue; }
                    catalogue.tracks.push({ transit: t, from: s, direction: directions[d], iterator: iterator,
                        seen: {}, count: 0, distance: 0 });
                }
            }
        }
        function trackWork() {
            for (var work = 0; work < 16 && catalogue.tracks.length; work++) {
                var job = catalogue.tracks[0], t = job.transit, iterator = job.iterator;
                if (t.failed) { catalogue.tracks.shift(); continue; }
                var pos = iterator.position, segment = iterator.segment, p = tile(pos);
                var found = segment && trackAt(p, t.ride, pos.direction, segment.type);
                var k = p ? key(p) + ":" + pos.direction : "invalid";
                if (!found || job.seen[k] || job.count++ >= 2048 || !isFinite(segment.length) || segment.length <= 0) {
                    t.failed = true; catalogue.tracks.shift(); continue;
                }
                job.seen[k] = true;
                var station = segment.type >= 1 && segment.type <= 3 ? found.element.station : null;
                if (station !== null && station !== job.from && t.stops.indexOf(station) >= 0) {
                    t.links.push({ from: job.from, to: station, distance: job.distance });
                    catalogue.tracks.shift(); continue;
                }
                job.distance += segment.length;
                if (!(job.direction > 0 ? iterator.next() : iterator.previous())) catalogue.tracks.shift();
            }
        }
        // Allow only the running direction on circuits and verified two-way connections on shuttle routes.
        function publishTransfers(t) {
            if (t.failed) return;
            var stops = t.stops, edges = {};
            for (var i = 0; i < stops.length; i++) edges[stops[i]] = [];
            for (var j = 0; j < t.links.length; j++) {
                var link = t.links[j];
                if (link.distance <= 0) return;
                edges[link.from].push(link);
            }
            if (stops.length > 2) {
                var visited = {}, pending = [stops[0]], ends = 0, seen = 0;
                while (pending.length) {
                    var s = pending.pop();
                    if (visited[s]) continue;
                    visited[s] = true; seen++;
                    var links = edges[s];
                    if (t.mode === 1 ? links.length !== 1 : links.length < 1 || links.length > 2) return;
                    if (links.length === 1) ends++;
                    for (var n = 0; n < links.length; n++) {
                        var to = links[n].to;
                        if (t.mode !== 1 && !edges[to].some(function (e) { return e.to === s; })) return;
                        pending.push(to);
                    }
                }
                if (seen !== stops.length || (t.mode !== 1 && ends !== 2)) return;
                if (t.mode === 1) for (var n = 0; n < stops.length; n++) {
                    var incoming = t.links.filter(function (e) { return e.to === stops[n]; }).length;
                    if (incoming !== 1) return;
                }
            }
            for (var i = 0; i < stops.length; i++) {
                var from = stops[i], portals = t.portals[from] || [], reachable = {}, pending = [from];
                if (!portals.length) continue;
                // Use track connectivity to verify reachability without adding estimated travel time to the score.
                while (pending.length) {
                    var at = pending.pop();
                    if (reachable[at]) continue;
                    reachable[at] = true;
                    for (var n = 0; n < edges[at].length; n++) pending.push(edges[at][n].to);
                }
                for (var j = 0; j < stops.length; j++) {
                    var to = stops[j], exit = t.exits[to];
                    if (to === from || !exit || (stops.length > 2 && !reachable[to])) continue;
                    var hop = { ride: t.ride, board: from, alight: to, exit: exit, exits: t.exits, portals: portals };
                    var k = key(exit);
                    if (!transfers[k]) transfers[k] = [];
                    transfers[k].push(hop);
                }
            }
        }
        function addRide(r) {
            if (!open(r, true)) return;
            var category = kind(r) || (r.classification !== "ride" ? "native" : null);
            var stations = r.stations || [], stops = [], isTransport = transport(r);
            for (var s = 0; s < stations.length; s++) if (stations[s].start) stops.push(s);
            var canTransfer = isTransport && stops.length >= 2 && [1, 4, 8].indexOf(r.mode) >= 0
                && !(r.flags & (1 << 4)) && r.vehicles && r.vehicles.length;
            var transit = null;
            if (canTransfer) {
                transit = { ride: r.id, mode: r.mode, stops: stops, stations: stations, exits: {}, portals: {}, links: [] };
                for (var i = 0; i < stops.length; i++) {
                    var exit = outside(stations[stops[i]].exit, r.id);
                    if (exit && pathAt(exit.x, exit.y, exit.z, false)) transit.exits[stops[i]] = exit;
                }
                catalogue.transits.push(transit); scheduleTracks(transit);
            }
            for (var j = 0; j < stops.length; j++) {
                var s = stops[j], station = stations[s], goal = { ride: r.id, station: s, kind: category };
                if (r.classification !== "ride") {
                    var p = tile(station.start), portals = [];
                    if (category && structure(p, "track", r.id)) for (var d = 0; d < 4; d++) {
                        var q = approach(p.x - DELTAS[d][0], p.y - DELTAS[d][1], p.z, d, false);
                        if (q) portals.push({ point: q, distance: 0 });
                    }
                    if (category) addGoal(goal, portals);
                    continue;
                }
                if (!category && !canTransfer) continue;
                var entry = outside(station.entrance, r.id, true);
                if (!entry || !permitted(entry, entry.direction, true)) continue;
                var task = { goal: goal, queue: [{ point: entry, distance: 0, entry: tile(station.entrance) }],
                    cursor: 0, seen: {}, portals: [] };
                task.transit = transit;
                catalogue.tasks.push(task);
            }
        }

        // Spread facility and queue entrance scans across ticks and bound loops within each queue.
        function catalogueWork() {
            if (!catalogue) catalogue = { rides: gameMap.rides || [], index: 0, tasks: [], tracks: [],
                transits: [], published: 0, ready: false };
            if (catalogue.ready) return;
            for (var r = 0; r < 2 && catalogue.index < catalogue.rides.length; r++) addRide(catalogue.rides[catalogue.index++]);
            for (var work = 0; work < 16 && catalogue.tasks.length; work++) {
                var task = catalogue.tasks[0];
                if (task.cursor >= task.queue.length || task.cursor >= QUEUE_LIMIT) {
                    if (task.goal.kind) addGoal(task.goal, task.portals);
                    if (task.transit) task.transit.portals[task.goal.station] = task.portals;
                    catalogue.tasks.shift(); continue;
                }
                var item = task.queue[task.cursor++], p = item.point, k = key(p);
                if (task.seen[k]) continue;
                task.seen[k] = true;
                var found = pathAt(p.x, p.y, p.z, true);
                if (!found) continue;
                if (!found.path.isQueue) { task.portals.push(item); continue; }
                if (found.path.ride !== task.goal.ride || found.path.station !== task.goal.station) continue;
                if (task.transit) {
                    var owners = queueOwners[p.x + ":" + p.y] || (queueOwners[p.x + ":" + p.y] = []);
                    owners.push({ z: p.z, slope: found.path.slopeDirection, ride: task.goal.ride, station: task.goal.station });
                }
                var nav = navigator(p, true, false), links = nav ? nav.getConnectedPaths() : [];
                for (var i = 0; i < links.length; i++) {
                    var n = links[i], q = tile(n.position), d = n.direction;
                    if (d === null || !q || task.seen[key(q)]) continue;
                    if (task.queue.length < QUEUE_LIMIT && permitted(q, (d + 2) & 3, true))
                        task.queue.push({ point: q, distance: item.distance + 1, entry: p });
                }
            }
            trackWork();
            if (catalogue.index === catalogue.rides.length && !catalogue.tasks.length && !catalogue.tracks.length) {
                for (var i = 0; i < 2 && catalogue.published < catalogue.transits.length; i++)
                    publishTransfers(catalogue.transits[catalogue.published++]);
                catalogue.ready = catalogue.published === catalogue.transits.length;
            }
        }
        function push(heap, label) {
            var i = heap.length; heap.push(label);
            while (i > 0) {
                var parent = (i - 1) >> 1;
                if (heap[parent].distance <= label.distance) break;
                heap[i] = heap[parent]; i = parent;
            }
            heap[i] = label;
        }
        function pop(heap) {
            var result = heap[0], last = heap.pop();
            if (heap.length) {
                var i = 0;
                while (i * 2 + 1 < heap.length) {
                    var child = i * 2 + 1;
                    if (child + 1 < heap.length && heap[child + 1].distance < heap[child].distance) child++;
                    if (heap[child].distance >= last.distance) break;
                    heap[i] = heap[child]; i = child;
                }
                heap[i] = last;
            }
            return result;
        }
        function field(category) {
            if (fields[category]) return fields[category];
            if (!catalogue || !catalogue.ready) return null;
            var f = { heap: [], labels: {}, size: 0, done: false, seeds: goals[category] || [], seed: 0, portal: 0 };
            fields[category] = f; fieldOrder.push(f);
            return f;
        }
        // Share two nearby facility candidates and transport alternatives, caching failures until the next refresh.
        function expand(f) {
            if (f.seed < f.seeds.length) {
                var goal = f.seeds[f.seed], portal = goal.portals[f.portal++];
                if (f.heap.length < FIELD_LIMIT) push(f.heap, { point: portal.point, goal: goal,
                    distance: portal.distance, next: null, via: null });
                else f.seedOverflow = true;
                if (f.portal === goal.portals.length) { f.seed++; f.portal = 0; }
                return;
            }
            if (!f.heap.length || f.size >= FIELD_LIMIT) {
                f.done = true; f.heap = []; return;
            }
            var label = pop(f.heap), k = key(label.point), slots = f.labels[k];
            if (!slots) slots = f.labels[k] = [[], []];
            var group = slots[label.via ? 1 : 0];
            // Retain walking-distance alternatives so other boarding stations can be compared as queues change.
            var peers = label.via ? group.filter(function (l) {
                return l.via.ride === label.via.ride && l.via.board === label.via.board;
            }) : group;
            if (group.length >= (label.via ? 4 : 2) || peers.length >= 2
                || peers.some(function (l) { return l.goal.ride === label.goal.ride; })) return;
            group.push(label); f.size++;
            var previous = predecessors(label.point);
            for (var i = 0; i < previous.length; i++) push(f.heap, { point: previous[i], goal: label.goal,
                distance: label.distance + 1, next: label, via: label.via });
            // Choose among multiple alighting stations while allowing only one transport ride per route.
            var hops = !f.walkOnly && !label.via ? transfers[k] || [] : [];
            for (var h = 0; h < hops.length; h++) {
                var hop = hops[h];
                for (var j = 0; j < hop.portals.length; j++) push(f.heap, { point: hop.portals[j].point,
                    goal: label.goal, distance: label.distance + hop.portals[j].distance,
                    next: label, via: hop, board: true, entry: hop.portals[j].entry });
            }
        }
        function reset(preservePlans, reason, trigger) {
            catalogue = null; fields = {}; nativeFields = {}; recoveryFields = {}; arrivalAreas = {}; fieldOrder = []; fieldCursor = 0;
            geometry = {}; geometrySize = 0; goals = {}; goalsByRide = {}; transfers = {};
            queueOwners = {}; queueCounts = {}; queuesKnown = false; queueCountAt = now - 40;
            if (!preservePlans) {
                Object.keys(plans).forEach(function (id) { drop(id, reason || "routing_reset", trigger); });
                plans = {}; cooldowns = {}; watches = {}; scan = null; nativeSignals = {};
            }
            rideCache = {}; inventoryCache = {}; refreshAt = now + 2400;
        }
        // Refresh calculation caches while preserving passenger tracking and active goals.
        function invalidate(action, rideId) {
            reset(true);
            if (typeof rideId === "number" && /^(ridecreate|ridedemolish)$/.test(action)) {
                Object.keys(nativeSignals).forEach(function (id) {
                    if (nativeSignals[id].ride === rideId) nativeSignals[id].ride = null;
                });
            }
            // Cancel only plans for the ride whose entrance, track, or operating settings changed.
            if (typeof rideId === "number" && /^(ride(create|demolish|entranceexitplace|entranceexitremove|setsetting|setvehicle)|trackplace)$/.test(action)) {
                Object.keys(plans).forEach(function (id) {
                    var label = plans[id].label;
                    if (label.goal.ride === rideId || (label.via && label.via.ride === rideId))
                        drop(id, "ride_structure_changed", action);
                });
            }
        }
        function record(plan, type, detail) { if (audit && plan.auditTrip) audit.event(plan.auditTrip, type, detail); }
        function drop(id, reason, trigger) {
            var plan = plans[id];
            if (movement) movement.release(id);
            if (access) access.restore(id);
            if (plan) record(plan, "cancelled", { reason: reason || "route_unavailable", trigger: trigger });
            delete plans[id]; cooldowns[id] = now + 1200;
        }
        function boarded(plan, occupant) {
            if (access && plan.guest !== undefined) access.restore(plan.guest);
            if (!plan.boarded) record(plan, "boarded", { car: occupant.car, station: occupant.station,
                evidence: "vehicle_manifest_after_plugin_route" });
            // Continue tracking confirmed passengers independently of the transport selection score.
            plan.boarded = true; plan.expires = now + 9600;
        }
        // Update countdown support and transport records only after verifying the connection to the native goal.
        function guided(id, changed, g) {
            var plan = plans[id];
            // Extend the native goal countdown only after the next path connection has passed validation.
            if (plan && plan.label.goal.native && g && g.lostCountdown > 0 && g.lostCountdown < 80) {
                var previousCountdown = g.lostCountdown;
                var countdown = Math.min(200, Math.max(80, plan.label.distance + 40));
                if (changes) changes.set(g, "lostCountdown", countdown); else g.lostCountdown = countdown;
                if (movement) movement.noteCountdown(id, previousCountdown, countdown);
                if (nativeSignals[id]) nativeSignals[id].countdown = countdown;
            }
            if (!audit || !plan || !plan.auditTrip) return;
            audit.guided(plan.auditTrip, changed);
            if (plan.alighted && !plan.continued) { plan.continued = true; record(plan, "continued"); }
        }

        // Scan watched transport vehicles incrementally and use complete manifests to detect boarding and alighting.
        function monitor() {
            if (!scan) {
                var ids = Object.keys(watches), oldest = null;
                for (var i = 0; i < ids.length; i++) {
                    var w = watches[ids[i]];
                    if (w.until < now) { delete watches[ids[i]]; continue; }
                    if (w.at + 16 > now) continue;
                    if (!oldest || w.at < oldest.at) oldest = w;
                }
                if (oldest) {
                    var r = ride(oldest.ride);
                    scan = { watch: oldest, queue: r && r.vehicles ? r.vehicles.slice() : [], index: 0, seen: {}, occupants: {} };
                }
            }
            if (!scan) return;
            for (var work = 0; work < 16 && scan.index < scan.queue.length; work++) {
                var id = scan.queue[scan.index++];
                if (id === null || scan.seen[id]) continue;
                scan.seen[id] = true;
                var car = gameMap.getEntity(id);
                if (!car || car.type !== "car" || car.ride !== scan.watch.ride) continue;
                var occupants = car.guests || [];
                for (var j = 0; j < occupants.length; j++) if (occupants[j] !== null)
                    scan.occupants[occupants[j]] = { car: car.id, station: car.currentStation };
                if (typeof car.nextCarOnTrain === "number") {
                    if (scan.queue.length < 1024) scan.queue.push(car.nextCarOnTrain);
                    else scan.invalid = true;
                }
            }
            if (scan.index >= scan.queue.length) {
                var completed = scan.watch;
                completed.occupants = scan.occupants; completed.invalid = scan.invalid; completed.at = now; scan = null;
                // Retain passenger tracking through the vehicle manifest even when onboard coordinates are hidden off-map.
                if (!completed.invalid) Object.keys(completed.occupants).forEach(function (guestId) {
                    var plan = plans[guestId];
                    if (plan && plan.wait && plan.wait.ride === completed.ride && plan.expires >= now) {
                        boarded(plan, completed.occupants[guestId]); completed.until = now + 160;
                    }
                });
            }
        }
        function tick(live, guests, elapsed) {
            now += elapsed || 1; rideCache = {}; inventoryCache = {};
            if (access) access.tick(elapsed);
            if (typeof gameMap.getRide !== "function" || typeof gameMap.getPathNavigator !== "function") return;
            if (now >= refreshAt) reset(true);
            catalogueWork(); countQueues(guests); monitor();
            var idle = 0;
            for (var work = 0; work < WORK && fieldOrder.length; work++) {
                var f = fieldOrder[fieldCursor++ % fieldOrder.length];
                if (f.done) { if (++idle >= fieldOrder.length) break; continue; }
                idle = 0; expand(f);
            }
            // The caller already limits cleanup frequency; do not compare against a separate reset-dependent clock.
            if (live) {
                Object.keys(plans).forEach(function (id) {
                    if (!live[id] || plans[id].expires < now) drop(id, live[id] ? "tracking_timeout" : "guest_removed");
                });
                Object.keys(cooldowns).forEach(function (id) { if (!live[id] || cooldowns[id] < now) delete cooldowns[id]; });
                Object.keys(nativeSignals).forEach(function (id) { if (!live[id]) delete nativeSignals[id]; });

            }
        }
        // Observe native pathfinding failure thresholds and briefly wait for the corresponding thought to become visible.
        function nativeHint(g, id, count, state) {
            if (!state) state = nativeSignals[id] = { countdown: count, ride: null, boundary: -1, until: 0, readAt: -8 };
            if (count === 0 || count > state.countdown) { state.ride = null; state.until = 0; state.boundary = -1; }
            state.countdown = count;
            if ((count === 59 || count === 29) && state.boundary !== count) {
                state.boundary = count; state.since = now; state.until = now + 240; state.readAt = now - 8;
            }
            // New thoughts may remain hidden through the API for 220 ticks; poll at eight-tick intervals.
            if (count > 0 && state.until > 0 && state.until >= now && state.readAt + 8 <= now) {
                state.readAt = now;
                var thoughts = g.thoughts || [];
                for (var i = 0; i < thoughts.length; i++) {
                    var t = thoughts[i], r = t.type === "cant_find" && t.freshness === 1
                        && t.freshTimeout <= Math.min(8, now - state.since) ? ride(t.item) : null;
                    if (r && open(r, true) && !transport(r)) {
                        state.ride = r.id; state.until = 0; delete cooldowns[id]; break;
                    }
                }
            }
            return state;
        }
        // Guests seeking the same facility share one route calculation, including transport alternatives.
        function nativeField(id) {
            if (nativeFields[id]) return nativeFields[id];
            if (!catalogue || !catalogue.ready || !goalsByRide[id] || Object.keys(nativeFields).length >= 8) return null;
            var seeds = goalsByRide[id].map(function (goal) {
                return { ride: goal.ride, station: goal.station, kind: goal.kind, portals: goal.portals, native: true };
            });
            var f = nativeFields[id] = { heap: [], labels: {}, size: 0, done: false, seeds: seeds, seed: 0, portal: 0 };
            fieldOrder.push(f);
            return f;
        }
        function choose(g, p, nativeRide) {
            var f = nativeRide !== null && nativeRide !== undefined ? nativeField(nativeRide) : field(need(g));
            var slots = f && f.labels[key(p)];
            if (!slots) return null;
            var walk = null, via = null;
            for (var i = 0; i < slots[0].length; i++) if (acceptable(g, slots[0][i].goal)
                && (!walk || slots[0][i].distance < walk.distance)) walk = slots[0][i];
            for (var j = 0; j < slots[1].length; j++) {
                var option = slots[1][j], r = ride(option.via.ride);
                if (open(r, true) && acceptable(g, option.goal)
                    && fare(r) + fare(ride(option.goal.ride)) <= g.cash
                    && isFinite(score(option)) && (!via || score(option) < score(via))) via = option;
            }
            // Select transport only when it saves more than five percent and more than eight score units.
            if (via && ((!walk && f.done) || (walk && score(via) + 8 < walk.distance && score(via) < walk.distance * 0.95))) return via;
            return walk;
        }
        function pending(g, nativeRide) {
            if (!catalogue || !catalogue.ready) return true;
            var f = nativeRide !== null && nativeRide !== undefined ? nativeField(nativeRide) : field(need(g));
            return !!f && !f.done;
        }
        function recordSelection(plan, g, p) {
            var chosen = plan.label;
            if (!audit || !chosen.via || plan.auditTrip) return;
            var transportRide = ride(chosen.via.ride), destinationRide = ride(chosen.goal.ride);
            plan.auditTrip = audit.start({ guest: g.id, transportRide: chosen.via.ride,
                transportName: transportRide.name, destinationRide: chosen.goal.ride, destinationName: destinationRide.name,
                destinationKind: chosen.goal.kind, plannedBoardStation: chosen.via.board, plannedExitStation: chosen.via.alight,
                selectedAt: p, lostCountdown: g.lostCountdown, estimatedCost: score(chosen),
                walkingCost: chosen.distance, queueGuests: queueSize(chosen.via), scoreModel: "walking_tiles_plus_queue_guests",
                destinationSource: chosen.goal.native ? "fresh_native_cant_find" : "plugin_needs" });
        }

        // Share checks for connected paths within two tiles of the actual exit at any alighting station.
        function nearExit(hop, p) {
            var ids = Object.keys(hop.exits), nearest = null, distance = Infinity;
            for (var i = 0; i < ids.length; i++) {
                var exit = hop.exits[ids[i]];
                if (Math.abs(exit.z - p.z) > 32 || Math.abs(exit.x - p.x) + Math.abs(exit.y - p.y) > 2) continue;
                var k = key(exit), area = arrivalAreas[k];
                if (!area) {
                    area = arrivalAreas[k] = {};
                    var queue = [{ point: exit, depth: 0 }];
                    for (var j = 0; j < queue.length; j++) {
                        var item = queue[j], at = item.point, nodeKey = key(at);
                        if (area[nodeKey] || !pathAt(at.x, at.y, at.z, false)) continue;
                        area[nodeKey] = true;
                        if (item.depth === 2) continue;
                        var nav = navigator(at, false, true), links = nav ? nav.getConnectedPaths() : [];
                        for (var n = 0; n < links.length; n++) {
                            var q = tile(links[n].position);
                            if (q && !links[n].isQueue && pathAt(q.x, q.y, q.z, false))
                                queue.push({ point: q, depth: item.depth + 1 });
                        }
                    }
                }
                if (area[key(p)]) {
                    var length = Math.abs(exit.x - p.x) + Math.abs(exit.y - p.y);
                    if (length < distance) { nearest = { station: Number(ids[i]) }; distance = length; }
                    else if (length === distance) nearest.station = null;
                }
            }
            return nearest;
        }
        // After an unexpected alighting, preserve the final facility and share up to eight recovery searches.
        function recovery(goal, p) {
            var existing = fields[goal.kind], slots = existing && existing.labels[key(p)];
            if (slots) for (var i = 0; i < slots[0].length; i++)
                if (slots[0][i].goal.ride === goal.ride) return { label: slots[0][i] };
            var k = goal.ride + ":" + goal.station, f = recoveryFields[k];
            if (!f) {
                if (Object.keys(recoveryFields).length >= 8) return {};
                f = recoveryFields[k] = { heap: [], labels: {}, size: 0, done: false,
                    seeds: [goal], seed: 0, portal: 0, walkOnly: true };
                fieldOrder.push(f);
            }
            var labels = f.labels[key(p)];
            return labels && labels[0].length ? { label: labels[0][0] } : { pending: !f.done };
        }

        // Prioritize confirmed native goals while comparing automatic destinations and transport routes.
        // Check native goal changes and guidance termination before reading coordinates or paths.
        function inspect(g, allowChoice, ownershipChecked, id) {
            if (typeof gameMap.getRide !== "function") return null;
            if (id === undefined) id = g.id;
            if (!ownershipChecked && movement && (movement.takeLost(id) || movement.external(id))) {
                if (plans[id]) drop(id, "movement_control_yielded");
                delete cooldowns[id]; return { hold: true };
            }
            // Read the guest ID and state once per inspection to reduce native property access.
            var plan = plans[id], count = g.lostCountdown;
            // Without a goal or active plan, return early during passive observation and calculate only on movement choice.
            if (!allowChoice && !plan && count === 0) {
                delete nativeSignals[id]; return null;
            }
            var previous = nativeSignals[id];
            // Skip unchanged unconfirmed goals without missing new clue thresholds or scheduled thought reads.
            if (!allowChoice && !plan && previous && previous.ride === null && previous.countdown === count
                && ((count !== 59 && count !== 29) || previous.boundary === count)
                && !(previous.until > 0 && previous.until >= now && previous.readAt + 8 <= now)) return null;
            var known = previous ? previous.ride : null, leaving = g.getFlag("leavingPark");
            var hint = leaving ? { ride: null } : nativeHint(g, id, count, previous);
            var resumed = hint.ride !== null && hint.ride !== known;
            if (!g.isInPark || leaving || (plan && plan.expires < now)) {
                if (plan) drop(id, plan.expires < now ? "tracking_timeout" : "guest_leaving");
                return null;
            }
            // Yield the old plan immediately when the native goal changes or conflicts with the auxiliary goal.
            var conflict = plan && (hint.ride !== null ? plan.label.goal.ride !== hint.ride
                : count > 0 && !plan.label.goal.native);
            if (conflict && !plan.wait) {
                drop(id, "native_goal_changed"); delete cooldowns[id]; plan = null;
            }
            if (plan && plan.label.goal.native && hint.ride === null && !plan.wait
                && !(plan.alighted && count === 0)) {
                drop(id, "native_goal_released"); plan = null;
            }
            if (!allowChoice && !plan && !resumed && hint.ride === null) return null;
            return { plan: plan, hint: hint, resumed: resumed };
        }
        function step(g, p, allowChoice, inspected) {
            var state = arguments.length > 3 ? inspected : inspect(g, allowChoice);
            if (!state || state.hold) return state;
            var plan = state.plan, hint = state.hint, resumed = state.resumed;
            if (plan && plan.wait) {
                var hop = plan.wait, w = watches[hop.ride];
                if (!open(ride(hop.ride), true) || !w || w.invalid) { drop(g.id, "transport_unavailable"); return null; }
                w.until = now + 160;
                if (w.occupants[g.id]) boarded(plan, w.occupants[g.id]);
                var queue = pathAt(p.x, p.y, p.z, true);
                if (!plan.boarded && queue && queue.path.isQueue && queue.path.ride === hop.ride && queue.path.station === hop.board) {
                    plan.enteredQueue = true; plan.queueRetry = false;
                    if (plan.auditTrip && plan.auditTrip.queueEnteredTick === undefined) plan.auditTrip.queueEnteredTick = now;
                    if (access) access.restore(g.id);
                }
                if (plan.boarded && !w.occupants[g.id] && w.at > plan.waitAt && pathAt(p.x, p.y, p.z, false)) {
                    // Resume on the same walking route if the guest moves within two exit tiles between manifest updates.
                    var resumeLabel = plan.label.next;
                    for (var n = 0; n < 2 && resumeLabel && !same(p, resumeLabel.point); n++) resumeLabel = resumeLabel.next;
                    var actualExit = nearExit(hop, p);
                    if (!actualExit) { drop(g.id, "alighting_unverified"); return null; }
                    plan.alighted = true;
                    record(plan, "alighted", { station: actualExit.station, position: p,
                        evidence: "left_vehicle_manifest_near_station_exit" });
                    if (resumeLabel && same(p, resumeLabel.point)) plan.label = resumeLabel;
                    else plan.recoveryGoal = plan.label.goal;
                    plan.wait = null; plan.boarded = false; plan.expires = now + 9600; resumed = true;
                    if (movement) movement.claim(g.id, 1);
                } else {
                    if (!plan.boarded && !plan.enteredQueue && (ride(hop.ride).flags & (1 << 9))) plan.queueRetry = true;
                    if (!plan.boarded && pathAt(p.x, p.y, p.z, false)) {
                        if (!same(p, plan.label.point)) {
                            // After a full-ride rejection, share only the walking search back to the same boarding station.
                            if (plan.queueRetry) {
                                var boardingGoal = { ride: hop.ride, station: hop.board, kind: "transport_entry",
                                    portals: [{ point: plan.label.point, distance: 0 }] };
                                var back = recovery(boardingGoal, p);
                                if (back.label && back.label.next) return allowChoice ? { point: back.label.next.point } : { resume: true };
                                if (!back.pending) drop(g.id, "boarding_path_unavailable");
                            } else drop(g.id, plan.enteredQueue ? "left_queue" : "left_boarding_area");
                        } else if (access && plan.label.entry) {
                            var entry = plan.label.entry, dst = g.destination;
                            var towardsEntry = Math.floor(dst.x / 32) === entry.x && Math.floor(dst.y / 32) === entry.y;
                            if ((towardsEntry && !access.active(g.id)) || (plan.queueRetry && now >= (plan.nextAdmission || 0))) {
                                if (!allowChoice) return { resume: true,
                                    admission: towardsEntry ? { ride: hop.ride, station: hop.board } : null };
                                return { point: entry, admission: { ride: hop.ride, station: hop.board } };
                            }
                        }
                    }
                    return { hold: true };
                }
            }
            if (plan && plan.recoveryGoal) {
                if (!acceptable(g, plan.recoveryGoal) || (!plan.recoveryGoal.native && need(g) !== plan.recoveryGoal.kind)) {
                    drop(g.id, "destination_changed"); return null;
                }
                var result = recovery(plan.recoveryGoal, p);
                if (result.label) { plan.label = result.label; delete plan.recoveryGoal; resumed = true; }
                else if (result.pending) return { hold: true };
                else { drop(g.id, "recovery_failed"); return null; }
            }
            // Complete guidance for guests stopped on the approach path without waiting for another direction choice.
            if (!allowChoice && plan && !plan.label.board && g.animation === "walking") {
                var end = plan.label;
                if (end.next && same(p, end.next.point)) end = end.next;
                if (!end.next && !end.board && same(p, end.point) && pathAt(p.x, p.y, p.z, false)) {
                    record(plan, "arrived", { evidence: "destination_approach_not_admission" });
                    if (end.goal.native) hint.ride = null;
                    if (movement) movement.release(g.id);
                    delete plans[g.id]; cooldowns[g.id] = now + 1200;
                    return { hold: true };
                }
            }
            if (!allowChoice) return resumed ? { resume: true } : null;
            if (!plan && g.lostCountdown > 0 && hint.ride === null) return { hold: true };
            if (plan && (!acceptable(g, plan.label.goal)
                || (!plan.label.goal.native && plan.label.goal.kind !== need(g)))) {
                drop(g.id, "destination_changed"); plan = null;
            }
            if (!plan && (!cooldowns[g.id] || cooldowns[g.id] <= now)) {
                var chosen = choose(g, p, hint.ride);
                if (chosen) {
                    // Keep an active transport transfer ahead of ordinary walking until boarding and alighting are handled.
                    if (movement && !movement.claim(g.id, chosen.via ? 3 : 1)) return { hold: true };
                    plan = plans[g.id] = { label: chosen, guest: g.id, expires: now + 9600 };
                    recordSelection(plan, g, p);
                }
            }
            // Retry pending shared searches from the same tile without recalculating completed failures.
            if (!plan) return (!cooldowns[g.id] || cooldowns[g.id] <= now) && pending(g, hint.ride)
                ? { hold: true, pending: true } : null;
            var label = plan.label;
            // Recheck fares before handing over to the station; the game controls payment after admission.
            if (label.via && !plan.alighted && !plan.wait) {
                var transportRide = ride(label.via.ride);
                if (!open(transportRide, true) || fare(transportRide) + fare(ride(label.goal.ride)) > g.cash) {
                    drop(g.id, !open(transportRide, true) ? "transport_unavailable" : "transport_unaffordable"); return null;
                }
            }
            if (!same(p, label.point)) {
                if (label.next && !label.board && same(p, label.next.point)) {
                    label = plan.label = label.next;
                }
                else if (label.goal.native) {
                    var revised = choose(g, p, label.goal.ride);
                    if (revised) { label = plan.label = revised; }
                    else return { hold: true, pending: pending(g, label.goal.ride) };
                } else { drop(g.id, "route_deviated"); return null; }
            }
            if (label.board) {
                record(plan, "boardingApproach");
                plan.wait = label.via; plan.waitAt = now; plan.expires = now + 9600;
                var w = watches[label.via.ride];
                if (!w) w = watches[label.via.ride] = { ride: label.via.ride, occupants: {}, at: -16, until: now + 160 };
                w.until = now + 160;
                if (access && label.entry) return { point: label.entry,
                    admission: { ride: label.via.ride, station: label.via.board } };
                return { hold: true };
            }
            if (!label.next) {
                record(plan, "arrived", { evidence: "destination_approach_not_admission" });
                if (label.goal.native) hint.ride = null;
                if (movement) movement.release(g.id);
                delete plans[g.id]; cooldowns[g.id] = now + 1200;
                return { hold: true };
            }
            return { point: label.next.point };
        }

        // Check active guidance and tracked native goal signals between full population observations.
        function observeUrgent(observer, recentGuests) {
            if (typeof gameMap.getEntity !== "function") return;
            var ids = {};
            Object.keys(plans).forEach(function (id) { ids[id] = true; });
            Object.keys(nativeSignals).forEach(function (id) {
                if (nativeSignals[id].countdown > 0) ids[id] = true;
            });
            Object.keys(ids).forEach(function (id) {
                var number = Number(id), signal = nativeSignals[id];
                // Fetch active plans afresh; only unconfirmed goals may reuse a live guest reference from the previous tick.
                var cached = recentGuests && !plans[id] && signal && signal.ride === null && recentGuests[id];
                var g = cached || gameMap.getEntity(number);
                if (cached && g.id !== number) return;
                if (g && g.type === "guest") observer(g);
            });
        }

        reset();
        return { tick: tick, step: step, inspect: inspect, reset: reset, invalidate: invalidate, drop: drop, guided: guided,
            observeUrgent: observeUrgent,
            yieldControl: function (id) {
                if (plans[id]) drop(id, "movement_control_yielded");
                delete cooldowns[id];
            },
            admitting: function (g, from, target, admission) {
                if (!access || !access.begin(g, from, target, admission.ride, admission.station)) return;
                var plan = plans[g.id];
                if (plan) {
                    plan.nextAdmission = now + 40;
                    if (plan.auditTrip) plan.auditTrip.preferenceAssist = "temporary_guest_preferences";
                }
            } };
    }

    function create(gameMap, gameContext, changes) {
        var enabled = true, clock = 0, nextObservationAt = 0, records = {}, suspended = {}, mapSize = gameMap.size;
        var recentGuests = {}, referencesAt = -1;
        var movement = createMovementControl(gameContext);
        // Detect actual path navigation capabilities instead of gating movement corrections by version number.
        var navigationAvailable = typeof gameMap.getPathNavigator === "function";
        var transportLog = createTransportLog(gameContext.sharedStorage, function () {
            return { name: typeof park !== "undefined" ? park.name : "Unknown park",
                scenario: typeof scenario !== "undefined" ? scenario.filename : null,
                gameTick: typeof date !== "undefined" ? date.ticksElapsed : null, size: gameMap.size,
                navigationAvailable: navigationAvailable };
        });
        var access = createTransportAccess(gameMap, gameContext, changes), pathGeneration = 0;
        var sites = {}, siteKeys = [], crowds = {}, pathBatch = null;
        var guidance = createGuidance(gameMap, guidedPath, transportLog, access, movement, changes);
        function key(x, y, z) { return x + ":" + y + ":" + z; }
        function valid(x, y) { return x > 0 && y > 0 && x < mapSize.x - 1 && y < mapSize.y - 1; }

        // Store recent tiles as height-aware numeric keys in a reusable fixed-size array.
        function tileKey(x, y, z) { return (z * mapSize.y + y) * mapSize.x + x; }
        function remember(r) {
            r.recent[r.nextRecent] = tileKey(r.x, r.y, r.z);
            r.nextRecent = (r.nextRecent + 1) % RECENT_TILES;
            if (r.recentCount < RECENT_TILES) r.recentCount++;
        }
        function wasVisited(r, target) {
            var value = tileKey(target.x, target.y, target.z);
            for (var i = 0; i < r.recentCount; i++) if (r.recent[i] === value) return true;
            return false;
        }

        // Share path snapshots only within one observation tick; do not retain element references into the next tick.
        function pathElements(x, y) {
            var k = x + ":" + y;
            if (pathBatch && pathBatch[k]) return pathBatch[k];
            var tile = gameMap.getTile(x, y), elements = [], length = tile.numElements;
            for (var i = 0; i < length; i++) {
                var e = tile.getElement(i), type = e.type, item = { type: type, isGhost: e.isGhost };
                if (!item.isGhost) {
                    if (type === "footpath") {
                        item.baseZ = e.baseZ; item.isHidden = e.isHidden;
                        item.isQueue = e.isQueue; item.slopeDirection = e.slopeDirection;
                        item.isBlockedByVehicle = e.isBlockedByVehicle; item.edges = e.edges;
                        if (item.isQueue) { item.ride = e.ride; item.station = e.station; }
                    } else if (type === "large_scenery" || type === "entrance" || type === "track") {
                        item.baseZ = e.baseZ; item.clearanceZ = e.clearanceZ;
                        if (type === "entrance") {
                            item.isHidden = e.isHidden; item.ride = e.ride; item.station = e.station; item.direction = e.direction;
                        }
                    }
                }
                elements.push(item);
            }
            if (pathBatch) pathBatch[k] = elements;
            return elements;
        }

        // Allow ordinary additions while excluding hidden picnic seat paths, overlapping paths, and table scenery.
        function plainPath(x, y, z, allowQueue) {
            if (!valid(x, y)) return null;
            var elements = pathElements(x, y), path = null, index = -1, pathCount = 0;
            for (var i = 0; i < elements.length; i++) {
                var e = elements[i];
                if (e.isGhost) continue;
                if (e.type === "footpath") {
                    pathCount++;
                    if (e.baseZ === z) { path = e; index = i; }
                } else if (e.type === "large_scenery" || e.type === "entrance" || e.type === "track") {
                    if (e.baseZ < z + 24 && e.clearanceZ > z) return null;
                }
            }
            if (pathCount !== 1 || !path || path.isHidden || (path.isQueue && !allowQueue) || path.slopeDirection !== null
                || path.isBlockedByVehicle) return null;
            return { path: path, index: index };
        }

        // Include slopes and clearly separated floors while excluding hidden seats and overlapping paths at the same height.
        function guidedPath(x, y, z, allowQueue) {
            if (!valid(x, y)) return null;
            var elements = pathElements(x, y), path = null, index = -1;
            for (var i = 0; i < elements.length; i++) {
                var e = elements[i];
                if (e.isGhost) continue;
                if (e.type === "footpath" && e.baseZ === z) {
                    if (path) return null;
                    path = e; index = i;
                }
            }
            if (!path || path.isHidden || path.isBlockedByVehicle || (path.isQueue && !allowQueue)) return null;
            var top = z + (path.slopeDirection === null ? 24 : 40);
            for (var i = 0; i < elements.length; i++) {
                var e = elements[i];
                if (e.isGhost) continue;
                if (e.type === "footpath" && e !== path) {
                    var otherTop = e.baseZ + (e.slopeDirection === null ? 24 : 40);
                    if (e.baseZ < top && otherTop > z) return null;
                } else if ((e.type === "large_scenery" || e.type === "entrance" || e.type === "track")
                    && e.baseZ < top && e.clearanceZ > z) return null;
            }
            return { path: path, index: index };
        }
        // Normalize changing foot height on a slope so it is not mistaken for a floor change or teleport.
        function locate(x, y, z, previous) {
            var tx = Math.floor(x / 32), ty = Math.floor(y / 32);
            if (previous && previous.x === tx && previous.y === ty && previous.generation === pathGeneration
                && Math.abs(z - pathHeight(previous.z, previous.slope, x, y)) <= 2) return previous;
            var elements = pathElements(tx, ty), result = null;
            for (var i = 0; i < elements.length; i++) {
                var e = elements[i];
                if (e.type !== "footpath" || e.isGhost || e.isHidden
                    || Math.abs(z - pathHeight(e.baseZ, e.slopeDirection, x, y)) > 2) continue;
                if (!guidedPath(tx, ty, e.baseZ, true)) continue;
                if (result) return null;
                result = { z: e.baseZ, slope: e.slopeDirection };
            }
            return result;
        }

        // Identify traversable three-way and four-way junctions without excluding directions marked as wide paths.
        function junctionSize(nav) {
            var edges = nav ? nav.permittedEdges & 15 : 0, count = 0;
            for (var d = 0; d < 4; d++) if (edges & (1 << d)) count++;
            return count >= 3 ? count : 0;
        }

        // Facility entrances and exits absent from path navigation do not necessarily indicate a dead end.
        function hasFacilityExit(x, y, z, edges) {
            for (var d = 0; d < 4; d++) {
                if (!(edges & (1 << d))) continue;
                var nx = x + DELTAS[d][0], ny = y + DELTAS[d][1];
                if (!valid(nx, ny)) continue;
                var elements = pathElements(nx, ny);
                for (var i = 0; i < elements.length; i++) {
                    var e = elements[i];
                    if (!e.isGhost && e.baseZ === z && (e.type === "entrance" || e.type === "track")) return true;
                }
            }
            return false;
        }

        // Look ahead up to eight tiles along a single corridor, including wide paths, to detect definite dead ends and loops.
        function routeIsDeadEnd(x, y, z, direction) {
            var seen = [tileKey(x, y, z)];
            x += DELTAS[direction][0]; y += DELTAS[direction][1];
            for (var step = 0; step < LOOK_AHEAD; step++) {
                var k = tileKey(x, y, z);
                if (seen.indexOf(k) >= 0) return true;
                seen.push(k);
                var current = plainPath(x, y, z);
                if (!current) return false;
                var nav = gameMap.getPathNavigator({ x: x * 32, y: y * 32 }, current.index,
                    { respectBanners: true, includeWidePaths: true, includeQueues: true });
                if (!nav) return false;
                var edges = (nav.permittedEdges & 15) & ~(1 << ((direction + 2) & 3));
                if (!edges) return true;
                var connected = nav.getConnectedPaths(), exits = 0, connectedEdges = 0, next = null;
                for (var i = 0; i < connected.length; i++) {
                    var n = connected[i], d = n.direction;
                    if (d === null || !(edges & (1 << d)) || (connectedEdges & (1 << d))) continue;
                    // Leave slopes and queues to native routing; stop the lookahead at a junction or the depth limit.
                    if (n.isSloped || n.isQueue || n.position.z !== z) return false;
                    connectedEdges |= 1 << d;
                    next = n; exits++;
                }
                if (hasFacilityExit(x, y, z, edges & ~connectedEdges) || exits > 1) return false;
                if (!next) return true;
                x = Math.floor(next.position.x / 32); y = Math.floor(next.position.y / 32); direction = next.direction;
            }
            return false;
        }

        function site(x, y, z) {
            var k = key(x, y, z), cached = sites[k];
            if (cached && cached.expires > clock) return cached.value;
            var value = null, current = plainPath(x, y, z);
            if (current) {
                var nav = gameMap.getPathNavigator({ x: x * 32, y: y * 32 }, current.index,
                    { respectBanners: true, includeWidePaths: true });
                var expected = junctionSize(nav);
                if (expected) {
                    var connected = nav.getConnectedPaths(), paths = {}, count = 0;
                    for (var i = 0; i < connected.length; i++) {
                        var n = connected[i], p = n.position, d = n.direction;
                        if (d === null || !(nav.permittedEdges & (1 << d)) || n.isSloped || n.isQueue || p.z !== z) continue;
                        var nx = Math.floor(p.x / 32), ny = Math.floor(p.y / 32);
                        if (!plainPath(nx, ny, z)) continue;
                        if (nx !== x + DELTAS[d][0] || ny !== y + DELTAS[d][1]) continue;
                        if (!paths[d]) { paths[d] = { x: nx, y: ny, z: z }; count++; }
                    }
                    if (count === expected) {
                        var deadEnds = 0;
                        for (var d = 0; d < 4; d++)
                            if (paths[d] && routeIsDeadEnd(x, y, z, d)) deadEnds |= 1 << d;
                        // Cache successful and failed lookaheads per junction instead of searching again for every guest.
                        value = { paths: paths, count: count, availableEdges: (nav.permittedEdges & 15) & ~deadEnds };
                    }
                }
            }
            if (!cached) {
                siteKeys.push(k);
                if (siteKeys.length > 4096) delete sites[siteKeys.shift()];
            }
            sites[k] = { expires: clock + 1200, value: value };
            return value;
        }

        // Revalidate the connection between the current and next tiles immediately before redirecting.
        function canRedirect(x, y, z, direction, target, guided, admission) {
            var current = guided ? guidedPath(x, y, z) : plainPath(x, y, z);
            var next = guided ? guidedPath(target.x, target.y, target.z, !!admission) : plainPath(target.x, target.y, z);
            // Allow only the boarding entrance step into its queue or station entrance; leave other queues untouched.
            if (admission && current) {
                var gate = gameMap.getPathNavigator({ x: x * 32, y: y * 32 }, current.index,
                    { respectBanners: true, includeWidePaths: true, includeQueues: true });
                if (!gate || !(gate.permittedEdges & (1 << direction))) return false;
                if (!next) {
                    var elements = pathElements(target.x, target.y);
                    for (var e = 0; e < elements.length; e++) {
                        var element = elements[e];
                        if (!element.isGhost && !element.isHidden && element.type === "entrance"
                            && element.ride === admission.ride && element.station === admission.station
                            && element.baseZ === target.z && element.direction === direction
                            && edgeHeight(z, current.path.slopeDirection, direction) === target.z) return true;
                    }
                    return false;
                }
                if (!next.path.isQueue || next.path.ride !== admission.ride || next.path.station !== admission.station) return false;
                var links = gate.getConnectedPaths();
                return links.some(function (n) { return n.direction === direction && n.isQueue
                    && Math.floor(n.position.x / 32) === target.x && Math.floor(n.position.y / 32) === target.y && n.position.z === target.z; });
            }
            if (!current || !next || !(next.path.edges & (1 << ((direction + 2) & 3)))) return false;
            var nav = gameMap.getPathNavigator({ x: x * 32, y: y * 32 }, current.index,
                { respectBanners: true, includeWidePaths: true });
            if (!nav || (!guided && !junctionSize(nav)) || !(nav.permittedEdges & (1 << direction))) return false;
            var connected = nav.getConnectedPaths(), edges = 0, found = false;
            for (var i = 0; i < connected.length; i++) {
                var n = connected[i], p = n.position;
                if (n.direction === null || (!guided && n.isSloped) || n.isQueue || (!guided && p.z !== z)) continue;
                edges |= 1 << n.direction;
                if (n.direction === direction && Math.floor(p.x / 32) === target.x && Math.floor(p.y / 32) === target.y
                    && p.z === target.z) found = true;
            }
            return found && (guided || (edges & 15) === (nav.permittedEdges & 15));
        }

        // Preserve the guest's walking lane when redirecting without changing position or the native facility goal.
        function redirect(g, tx, ty, chosen, proposed, target) {
            var dst = g.destination, destinationX = target.x * 32 + 16, destinationY = target.y * 32 + 16;
            var offset = (proposed & 1) ? dst.y - (ty + DELTAS[proposed][1]) * 32 - 16
                : dst.x - (tx + DELTAS[proposed][0]) * 32 - 16;
            offset = Math.max(-3, Math.min(4, offset));
            if (chosen & 1) {
                destinationX = Math.max(destinationX - 3, Math.min(destinationX + 3, g.x));
                destinationY += offset;
            } else {
                destinationX += offset;
                destinationY = Math.max(destinationY - 3, Math.min(destinationY + 3, g.y));
            }
            var destination = { x: destinationX, y: destinationY };
            if (changes) { changes.set(g, "direction", chosen); changes.set(g, "destination", destination); }
            else { g.direction = chosen; g.destination = destination; }
        }

        // Share tile counts within the same tick, excluding staff and guests at other heights.
        function count(target) {
            var k = key(target.x, target.y, target.z);
            if (Object.prototype.hasOwnProperty.call(crowds, k)) return crowds[k];
            var people = gameMap.getAllEntitiesOnTile("guest", { x: target.x * 32, y: target.y * 32 }), total = 0;
            for (var i = 0; i < people.length; i++) {
                var g = people[i];
                if (Math.floor(g.x / 32) === target.x && Math.floor(g.y / 32) === target.y && g.z === target.z) total++;
            }
            crowds[k] = total;
            return total;
        }

        // Suspend crowd steering during external guidance and reassess the current position when control returns.
        function mayObserve(id) {
            var lost = movement.takeLost(id), external = movement.external(id);
            if (lost || external) {
                guidance.yieldControl(id); delete records[id]; suspended[id] = true;
            }
            return !external;
        }
        function observe(g) {
            if (!enabled || !navigationAvailable || !g || g.type !== "guest") return;
            var id = g.id;
            if (referencesAt === clock) recentGuests[id] = g;
            if (mayObserve(id)) observePosition(g, undefined, id);
        }
        // Read only signals for unconfirmed goals; preserve positional checks for confirmed routes and transport transitions.
        function observeUrgentGuest(g) {
            if (!enabled || !navigationAvailable || !g || g.type !== "guest") return;
            var id = g.id;
            if (!mayObserve(id)) return;
            var state = guidance.inspect(g, false, true, id);
            if (state && (state.plan || state.resumed || (state.hint && state.hint.ride !== null))) observePosition(g, state, id);
        }
        // Infer entry direction from a one-tile move and reset history after teleportation or a floor change.
        function observePosition(g, state, id) {
            if (state && state.hold) return;
            var x = g.x, y = g.y, z = g.z, tx = Math.floor(x / 32), ty = Math.floor(y / 32);
            if (!valid(tx, ty)) { delete records[id]; return; }
            // Start tracking only from valid path positions, avoiding new subscriptions for hidden onboard coordinates.
            if (state === undefined) state = guidance.inspect(g, false, true, id);
            if (state && state.hold) return;
            var r = records[id];
            // Return early on an already handled tile unless guidance resumes, while checking slope height and geometry changes.
            if (r && r.handled && !suspended[id] && !(state && (state.plan || state.resumed))
                && r.x === tx && r.y === ty && r.generation === pathGeneration
                && Math.abs(z - pathHeight(r.z, r.slope, x, y)) <= 2) return;
            var location = locate(x, y, z, r);
            if (!location) { delete records[id];
                guidance.step(g, { x: tx, y: ty, z: z }, false, state); return; }
            z = location.z;
            if (!r) {
                r = records[id] = { x: tx, y: ty, z: z, incoming: -1, handled: true,
                    slope: location.slope, generation: pathGeneration,
                    recent: new Array(RECENT_TILES), recentCount: 0, nextRecent: 0 };
            } else if (r.z !== z || r.x !== tx || r.y !== ty) {
                var incoming = -1;
                for (var d = 0; d < 4; d++)
                    if (tx - r.x === DELTAS[d][0] && ty - r.y === DELTAS[d][1]
                        && edgeHeight(r.z, r.slope, d) !== null
                        && edgeHeight(r.z, r.slope, d) === edgeHeight(z, location.slope, (d + 2) & 3)) incoming = d;
                if (incoming >= 0) {
                    remember(r);
                }
                else { r.recentCount = 0; r.nextRecent = 0; }
                r.x = tx; r.y = ty; r.z = z; r.incoming = incoming; r.handled = incoming < 0;
            }
            r.slope = location.slope; r.generation = pathGeneration;
            if (suspended[id]) { r.handled = false; delete suspended[id]; }
            var point = { x: tx, y: ty, z: z, slope: location.slope };
            // Do not redirect guests in queues or vehicles; only track their boarding state.
            var waiting = guidance.step(g, point, false, state);
            if (waiting && waiting.hold) return;
            if (waiting && waiting.resume) r.handled = false;
            if (r.handled || (!(waiting && waiting.admission)
                && (Math.abs(x - tx * 32 - 16) > 8 || Math.abs(y - ty * 32 - 16) > 8))) return;

            // Destination guidance accepts any countdown and excludes only leaving or frozen guests.
            if (!g.isInPark || g.animation !== "walking" || g.getFlag("leavingPark")
                || g.getFlag("positionFrozen") || g.getFlag("animationFrozen")) return;
            var dst = g.destination, dx = Math.floor(dst.x / 32) - tx, dy = Math.floor(dst.y / 32) - ty;
            if (dx === 0 && dy === 0) return;
            r.handled = true;
            var forward = r.incoming, proposed = -1;
            for (var d = 0; d < 4; d++) if (dx === DELTAS[d][0] && dy === DELTAS[d][1]) proposed = d;
            if (proposed < 0 || g.direction !== proposed) return;
            var route = guidance.step(g, point, true);
            if (route) {
                if (route.hold) { if (route.pending) r.handled = false; return; }
                var target = route.point, direction = -1;
                for (var d = 0; d < 4; d++) if (target.x === tx + DELTAS[d][0] && target.y === ty + DELTAS[d][1]) direction = d;
                if (direction >= 0 && canRedirect(tx, ty, z, direction, target, true, route.admission)) {
                    if (route.admission) guidance.admitting(g, point, target, route.admission);
                    if (direction !== proposed) redirect(g, tx, ty, direction, proposed, target);
                    guidance.guided(g.id, direction !== proposed, g);
                    return;
                }
                guidance.drop(g.id, "next_tile_unavailable");
            }
            // Apply the zero-countdown filter only to crowd distribution without destination guidance.
            if (g.lostCountdown !== 0) return;
            var junction = site(tx, ty, z), reverse = (forward + 2) & 3;

            // Leave turns and reversals to the game when the forward route is blocked or the path ends.
            if (!junction || !junction.paths[forward] || !junction.paths[reverse]) return;
            var availableEdges = junction.availableEdges & ~(1 << reverse);
            // If every route is blocked, preserve native movement so the guest can turn back.
            if (!availableEdges) return;
            var forwardBlocked = !(availableEdges & (1 << forward));
            var forwardCount = forwardBlocked ? 0 : count(junction.paths[forward]), chosen = forward;

            // Avoid a definite forward dead end before crowd and chance checks; retain ordinary corridor thresholds.
            if (forwardBlocked || (forwardCount > LIMIT && gameContext.getRandom(0, 10) < (junction.count === 3 ? 5 : 3))) {
                var candidates = [], amounts = [null, null, null, null];
                for (var direction = 0; direction < 4; direction++) {
                    if (!(availableEdges & (1 << direction))) continue;
                    candidates.push(direction);
                    amounts[direction] = direction === forward ? forwardCount : count(junction.paths[direction]);
                }
                // Prefer tiles outside the five recent visits, but allow revisits when every candidate has been visited.
                var unvisited = [];
                for (var i = 0; i < candidates.length; i++)
                    if (!wasVisited(r, junction.paths[candidates[i]])) unvisited.push(candidates[i]);
                if (unvisited.length > 0) candidates = unvisited;
                var minimum = Infinity, choices = [];
                for (var i = 0; i < candidates.length; i++) {
                    var direction = candidates[i], amount = amounts[direction];
                    if (amount < minimum) { minimum = amount; choices = []; }
                    if (amount === minimum) choices.push(direction);
                }
                if (forwardBlocked && choices.indexOf(proposed) >= 0) chosen = proposed;
                else if (choices.indexOf(forward) < 0 && choices.length > 0)
                    chosen = choices.length === 1 ? choices[0] : choices[gameContext.getRandom(0, choices.length)];
            }
            if (chosen === proposed) return;
            var target = junction.paths[chosen];
            if (!canRedirect(tx, ty, z, chosen, target)) return;

            redirect(g, tx, ty, chosen, proposed, target);
        }

        function flush() { access.restoreAll(); if (transportLog) transportLog.flush(); }
        function invalidate(action, rideId) {
            mapSize = gameMap.size;
            recentGuests = {}; referencesAt = -1;
            pathGeneration++;
            if (pathBatch) pathBatch = {};
            sites = {}; siteKeys = []; crowds = {}; guidance.invalidate(action, rideId);
            if (transportLog && action) transportLog.action("refreshed", action);
        }
        function reset(reason, trigger) {
            mapSize = gameMap.size;
            recentGuests = {}; referencesAt = -1;
            if (pathBatch) pathBatch = {};
            records = {}; suspended = {}; sites = {}; siteKeys = []; crowds = {};
            nextObservationAt = 0;
            guidance.reset(false, reason, trigger);
            movement.reset();
            if (transportLog) transportLog.action("fullResets", trigger || reason || "manual_reset");
            flush();
        }
        function changeMap() {
            if (typeof ui !== "undefined" && typeof ui.closeWindows === "function")
                ui.closeWindows("guest-distribution");
            access.changeMap();
            reset("map_changed", "map.change");
            if (transportLog) { transportLog.newSession(); transportLog.enabled(enabled); }
        }
        function setEnabled(value) {
            enabled = !!value; reset("toggle_changed", "toggle");
            if (transportLog) transportLog.enabled(enabled);
        }
        // Price, name, and color changes do not alter path connectivity and do not trigger a full reset.
        function handleAction(e) {
            if (!e || (e.result && e.result.error)) return;
            var action = e.action, args = e.args || {};
            // Ghost previews do not change committed path connectivity, so preserve walking route caches.
            if (args.flags & 64) return;
            if (action === "pausetoggle" || action === "loadorquit") { flush(); return; }
            if (action === "mapchangesize") { reset("map_resized", action); return; }
            if (/^(footpath(place|layoutplace|remove|additionplace|additionremove)|banner(place|remove|setstyle)|((small|large)scenery|wall)(place|remove)|clearscenery|tilemodify|land(buyrights|lower|raise|setheight|setrights|smooth)|water(lower|raise|setheight)|parkentrance(place|remove)|ride(create|demolish|entranceexitplace|entranceexitremove|setstatus|setsetting|setvehicle)|track(design|place|remove|setbrakespeed)|mazeplacetrack|mazesettrack)$/.test(action)) {
                invalidate(action, args.ride);
            } else if (transportLog && /^(rideset(price|name|appearance|colourscheme)|bannerset(name|colour)|(smallscenery|largescenery|wall)setcolour|surfacesetstyle)$/.test(action)) {
                transportLog.action("ignored", action);
            }
        }

        // Observe all ordinary guests every two ticks while ownership, shared searches, and recovery clocks advance each tick.
        function tick(elapsed) {
            var previousClock = clock;
            clock += typeof elapsed === "number" && elapsed > 0 ? elapsed : 1;
            crowds = {};
            if (!enabled || !navigationAvailable) { if (transportLog) transportLog.tick(); return; }
            // Refresh map dimensions once per tick rather than creating a new value for each guest.
            mapSize = gameMap.size;
            var cleanup = Math.floor((clock - 1) / 40) !== Math.floor((previousClock - 1) / 40);
            var full = clock >= nextObservationAt || cleanup;
            var all = full ? gameMap.getAllEntities("guest") : undefined;
            if (full) {
                nextObservationAt = clock + OBSERVE_INTERVAL;
                recentGuests = {}; referencesAt = clock;
            }
            if (cleanup) {
                var live = {};
                for (var i = 0; i < all.length; i++) live[all[i].id] = true;
                Object.keys(records).forEach(function (id) { if (!live[id]) delete records[id]; });
                Object.keys(suspended).forEach(function (id) { if (!live[id]) delete suspended[id]; });
            }
            // Limit shared snapshots to this call so traffic changes and path edits remain visible on later ticks.
            pathBatch = {};
            var completed = false;
            try {
                movement.tick(live);
                guidance.tick(live, all, clock - previousClock);
                if (full) {
                    for (var n = 0; n < all.length; n++) observe(all[n]);
                } else guidance.observeUrgent(observeUrgentGuest, clock === referencesAt + 1 ? recentGuests : null);
                completed = true;
            } finally {
                pathBatch = null;
                // Reuse references only once on the next tick; discard them after map changes or interrupted processing.
                if (!full || !completed) { recentGuests = {}; referencesAt = -1; }
            }
            if (transportLog) transportLog.tick();
        }
        return { tick: tick, observe: observe, reset: reset, changeMap: changeMap, flush: flush, invalidate: invalidate,
            handleAction: handleAction, setEnabled: setEnabled,
            releaseMovement: movement.reset,
            isEnabled: function () { return enabled; } };
    }

    // Only the server plans auxiliary routes; shared actions apply changes, and clients do not duplicate route caches.
    function createMultiplayer(gameMap, gameContext, net, onSetting, makeController) {
        var APPLY = "guest-distribution-apply", SETTING = "guest-distribution-setting", KEY = "multiplayerV1";
        var PREFS = "transportPreferences", MAX_BATCH = 128, MAX_AGE = 8;
        var relaxed = { minIntensity: 0, maxIntensity: 15, nauseaTolerance: 3 };
        var planner = null, staged = {}, pending = null, virtualPrefs = null, lastTick = null, seed = 0x6d2b79f5;
        makeController = makeController || create;
        function copy(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
        function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
        function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
        function multiplayer() { return net.mode !== "none"; }
        function at() { return typeof date !== "undefined" ? date.ticksElapsed : 0; }
        function store() { return gameContext.getParkStorage("Guest Distribution"); }
        function state() {
            var s = store().get(KEY);
            return s && s.schema === 1 ? s : { schema: 1, enabled: true, epoch: 0, serial: 0 };
        }
        function canConfigure(id) {
            if (!multiplayer() || id === 0) return true;
            var players = net.players || [], groups = net.groups || [];
            return players.some(function (p) { return p.id === id && groups.some(function (g) {
                return g.id === p.group && (g.permissions || []).indexOf("park_properties") >= 0;
            }); });
        }
        function error(message) { return { error: 1, errorTitle: "Guest Distribution", errorMessage: message }; }
        function localAction(e) { return multiplayer() && (e.isClientOnly || ((e.args || {}).flags & 96)); }
        function integer(n, low, high) { return typeof n === "number" && isFinite(n) && Math.floor(n) === n && n >= low && n <= high; }
        function validValue(k, v) {
            if (k === "destination") return v && integer(v.x, 0, gameMap.size.x * 32 - 1) && integer(v.y, 0, gameMap.size.y * 32 - 1);
            return integer(v, 0, k === "direction" || k === "nauseaTolerance" ? 3 : k === "lostCountdown" ? 255 : 15);
        }
        function validRow(row) {
            if (!row || !integer(row.id, 0, 0x7fffffff) || !row.before || !row.values || !Array.isArray(row.cell)
                || row.cell.length !== 3 || !row.cell.every(function (n) { return integer(n, -32768, 32767); })) return false;
            var keys = Object.keys(row.values);
            if (keys.some(function (k) { return ["direction", "destination", "lostCountdown", "minIntensity", "maxIntensity", "nauseaTolerance"].indexOf(k) < 0
                || !validValue(k, row.values[k]) || !validValue(k, row.before[k]); })) return false;
            if (own(row.values, "direction") !== own(row.values, "destination")) return false;
            if (own(row, "preference") && row.preference !== null) {
                var p = row.preference;
                if (!p || p.networkIdentity !== row.id || !p.values || !p.from || !p.target
                    || Object.keys(relaxed).some(function (k) { return !validValue(k, p.values[k]); })) return false;
            }
            return true;
        }
        // Expose pending values so preference relaxation and restoration do not undo each other within the same tick.
        function effective(g, k) {
            var row = staged[g.id];
            if (row && own(row.values, k)) return row.values[k];
            row = pending && pending.byId[g.id];
            return row && own(row.values, k) ? row.values[k] : g[k];
        }
        function rowFor(g) {
            return staged[g.id] || (staged[g.id] = { id: g.id,
                cell: [Math.floor(g.x / 32), Math.floor(g.y / 32), g.z], before: {}, values: {} });
        }
        var changes = { get: effective, set: function (g, k, value) {
            var before = copy(effective(g, k)), row = rowFor(g);
            if (!own(row.before, k)) row.before[k] = before;
            row.values[k] = copy(value);
        } };
        function start() {
            if (planner || net.mode !== "server") return;
            virtualPrefs = copy(store().get(PREFS, { schema: 1, guests: {} }));
            if (!virtualPrefs || virtualPrefs.schema !== 1 || !virtualPrefs.guests) virtualPrefs = { schema: 1, guests: {} };
            // Server-only randomness does not consume the game's shared random state; send only the chosen outcome.
            var adapter = { sharedStorage: gameContext.sharedStorage, getRandom: function (min, max) {
                seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
                return min + Math.floor((seed >>> 0) / 4294967296 * (max - min));
            }, getParkStorage: function () { return {
                get: function (key, fallback) { return key === PREFS ? virtualPrefs : fallback; },
                set: function (key, value) { if (key === PREFS) virtualPrefs = value; }
            }; } };
            planner = makeController(gameMap, adapter, changes);
            if (!state().enabled) planner.setEnabled(false);
            lastTick = at() - 1;
        }
        function stop() {
            if (planner) planner.releaseMovement();
            planner = null; staged = {}; pending = null; virtualPrefs = null; lastTick = null;
        }
        // Do not cap guest inspection counts; batch only changed guests and allow one pending transmission at a time.
        function publish() {
            if (net.mode !== "server" || pending || !planner) return;
            var actual = store().get(PREFS, { schema: 1, guests: {} }), desired = virtualPrefs.guests || {}, prefs = {};
            actual = actual && actual.guests || {};
            Object.keys(desired).forEach(function (id) {
                if (!same(desired[id], actual[id])) prefs[id] = desired[id];
            });
            Object.keys(actual).forEach(function (id) { if (!own(desired, id)) prefs[id] = null; });
            var ids = Object.keys(staged);
            Object.keys(prefs).forEach(function (id) { if (!own(staged, id)) ids.push(id); });
            ids.sort(function (a, b) { return Number(a) - Number(b); });
            if (!ids.length) return;
            var rows = [], byId = {};
            for (var i = 0; i < ids.length && rows.length < MAX_BATCH; i++) {
                var id = ids[i], row = staged[id] || { id: Number(id), cell: [0, 0, 0], before: {}, values: {} };
                if (own(prefs, id)) row.preference = copy(prefs[id]);
                delete staged[id]; rows.push(row); byId[id] = row;
            }
            var s = state(), packet = { epoch: s.epoch, serial: s.serial + 1, tick: at(), rows: rows, flags: 8 };
            var waiting = pending = { byId: byId };
            gameContext.executeAction(APPLY, packet, function () { if (pending === waiting) pending = null; });
        }
        // Discard stale movement commands after a guest moves or changes activity, while still ensuring preference recovery.
        function applyRow(row, fresh, enabled, preferences) {
            var g = gameMap.getEntity(row.id), values = row.values;
            if (g && g.type === "guest") {
                var sameTile = Math.floor(g.x / 32) === row.cell[0] && Math.floor(g.y / 32) === row.cell[1]
                    && Math.abs(g.z - row.cell[2]) <= 16;
                var walking = fresh && enabled && sameTile && g.isInPark && g.animation === "walking"
                    && !g.getFlag("leavingPark") && !g.getFlag("positionFrozen") && !g.getFlag("animationFrozen");
                if (walking && own(values, "direction") && g.direction === row.before.direction && same(g.destination, row.before.destination)) {
                    g.direction = values.direction; g.destination = values.destination;
                }
                if (walking && own(values, "lostCountdown") && g.lostCountdown > 0 && g.lostCountdown <= row.before.lostCountdown)
                    g.lostCountdown = values.lostCountdown;
                Object.keys(relaxed).forEach(function (k) {
                    if (!own(values, k) || g[k] !== row.before[k]) return;
                    // Restore original preferences regardless of movement, pause state, or whether the plugin is enabled.
                    if (values[k] !== relaxed[k] || (fresh && enabled && sameTile)) g[k] = values[k];
                });
            }
            if (own(row, "preference")) {
                if (row.preference === null || !g || g.type !== "guest") delete preferences[row.id];
                else preferences[row.id] = row.preference;
            }
        }
        function restoreSharedPreferences() {
            var saved = store().get(PREFS), entries = saved && saved.guests || {};
            Object.keys(entries).forEach(function (id) {
                var g = gameMap.getEntity(Number(id)), p = entries[id];
                if (!g || g.type !== "guest" || !p.values) return;
                Object.keys(relaxed).forEach(function (k) { if (g[k] === relaxed[k] && validValue(k, p.values[k])) g[k] = p.values[k]; });
            });
            store().set(PREFS, { schema: 1, guests: {} });
        }
        gameContext.registerAction(APPLY, function (e) {
            if (multiplayer() && (e.player !== 0 || localAction(e))) return error("Only the server can apply routing updates.");
            var a = e.args;
            if (!a || !integer(a.epoch, 0, 0x7fffffff) || !integer(a.serial, 1, 0x7fffffff) || !integer(a.tick, 0, 0xffffffff)
                || !Array.isArray(a.rows) || a.rows.length > MAX_BATCH || !a.rows.every(validRow)) return error("Invalid routing update.");
            return { cost: 0 };
        }, function (e) {
            var s = state(), a = e.args;
            // Reject obsolete epochs and processed packets; late joiners continue from the serial stored in the park.
            if (a.epoch !== s.epoch || a.serial !== s.serial + 1) return { cost: 0 };
            var preferences = store().get(PREFS, { schema: 1, guests: {} });
            if (!preferences || preferences.schema !== 1 || !preferences.guests) preferences = { schema: 1, guests: {} };
            var age = at() - a.tick;
            a.rows.forEach(function (row) { applyRow(row, age >= 0 && age <= MAX_AGE, s.enabled, preferences.guests); });
            store().set(PREFS, preferences); s.serial = a.serial; store().set(KEY, s);
            return { cost: 0 };
        });
        gameContext.registerAction(SETTING, function (e) {
            if (localAction(e) || !canConfigure(e.player)) return error("Park properties permission is required.");
            return e.args && typeof e.args.enabled === "boolean" ? { cost: 0 } : error("Invalid setting.");
        }, function (e) {
            var s = state();
            if (s.enabled === e.args.enabled) return { cost: 0 };
            s.enabled = e.args.enabled; s.epoch++; s.serial = 0; store().set(KEY, s);
            if (multiplayer()) restoreSharedPreferences();
            staged = {}; pending = null;
            if (planner) planner.setEnabled(s.enabled);
            if (onSetting) onSetting(s.enabled);
            return { cost: 0 };
        });
        return { isEnabled: function () { return state().enabled; },
            canConfigure: function () { return canConfigure(multiplayer() && net.currentPlayer ? net.currentPlayer.id : 0); },
            setEnabled: function (enabled) { gameContext.executeAction(SETTING, { enabled: !!enabled, flags: 8 }); },
            tick: function () {
                if (net.mode !== "server") return;
                start(); if (pending) return;
                if (Object.keys(staged).length) { publish(); return; }
                var now = at(), elapsed = lastTick === null || now <= lastTick ? 1 : now - lastTick;
                lastTick = now; planner.tick(elapsed); publish();
            },
            handleAction: function (e) {
                if (net.mode !== "server" || !planner || !e || !e.result || e.result.error || localAction(e)
                    || e.action.indexOf("guest-distribution-") === 0) return;
                planner.handleAction(e); publish();
            },
            flush: function () { if (net.mode === "server" && planner) { planner.flush(); publish(); } },
            publish: publish, stop: stop };
    }

    function main() {

        // Remove this plugin's legacy diagnostics once while preserving other plugins' stored data.
        try {
            if (context.sharedStorage.has("guestCrowdRouting.diagnostics"))
                context.sharedStorage.set("guestCrowdRouting.diagnostics", undefined);
        } catch (error) {}

        var net = typeof network !== "undefined" ? network : { mode: "none" }, controller = null, mode = null;
        var shared = createMultiplayer(map, context, net, function (enabled) { if (controller) controller.setEnabled(enabled); });
        // Release existing ownership on server startup and connection transitions without mutating guests in read-only callbacks.
        function current() {
            if (mode === net.mode) return;
            if (controller) controller.releaseMovement();
            shared.stop(); controller = null; mode = net.mode;
            if (mode === "none") { controller = create(map, context); if (!shared.isEnabled()) controller.setEnabled(false); }
        }
        current();
        context.subscribe("interval.tick", function () { current(); if (controller) controller.tick(); else shared.tick(); });
        context.subscribe("action.execute", function (e) { current(); if (controller) controller.handleAction(e); else shared.handleAction(e); });
        context.subscribe("map.change", function () { shared.stop(); if (controller) controller.changeMap(); });
        context.subscribe("map.save", function () { if (controller) controller.flush(); else shared.flush(); });
        // Apply preference recovery through shared server actions while paused; the timer does not calculate routes.
        context.setInterval(function () { current(); if (!controller) shared.publish(); }, 100);

        // Provide one independent switch for crowd distribution, destination guidance, and transport transfers.
        if (typeof ui !== "undefined") ui.registerMenuItem("Guest Distribution", function () {
            var existing = ui.getWindow("guest-distribution");
            if (existing) { existing.bringToFront(); return; }
            ui.openWindow({ classification: "guest-distribution", title: "Guest Distribution", width: 330, height: 72,
                widgets: [{ type: "checkbox", name: "enabled", x: 12, y: 26, width: 290, height: 14,
                    text: "Enable Guest Distribution", isChecked: shared.isEnabled(), isDisabled: !shared.canConfigure(), onChange: shared.setEnabled },
                    { type: "label", x: 12, y: 46, width: 306, height: 14, text: "Crowd routing and destination assistance." }],
                onUpdate: function () {
                    var window = ui.getWindow("guest-distribution"); if (!window) return;
                    var checkbox = window.findWidget("enabled"); checkbox.isChecked = shared.isEnabled(); checkbox.isDisabled = !shared.canConfigure();
                } });
        });
    }
    return { create: create, createGuidance: createGuidance, createTransportLog: createTransportLog,
        createTransportAccess: createTransportAccess, createMovementControl: createMovementControl,
        createMultiplayer: createMultiplayer, main: main, version: VERSION };
})();
registerPlugin({ name: "Guest Distribution", version: "1.0.1", authors: ["UsurperG"], type: "remote",
    licence: "GPL-3.0-only", targetApiVersion: 124, main: GuestDistribution.main });
