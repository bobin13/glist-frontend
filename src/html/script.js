// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Locally, talk to glist-backend on port 3000. In production the Netlify site proxies
// /api/* to the Vercel backend (see netlify.toml), so requests are same-origin and the
// session cookie is first-party.
const IS_LOCAL_DEV = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
const API_URL = IS_LOCAL_DEV ? "http://localhost:3000/api/" : "/api/";

const ACTIVE_LIST_KEY = "glist.activeListId";
const REMOVED_ITEM_RETENTION_MS = 24 * 60 * 60 * 1000;

// Grocery sections in store-walk order. Same ids as CATEGORIES in glist-backend/src/lib/categories.js.
const CATEGORIES = [
    { id: "produce", label: "Produce" },
    { id: "bakery", label: "Bakery" },
    { id: "meat", label: "Meat & Seafood" },
    { id: "dairy", label: "Dairy & Eggs" },
    { id: "frozen", label: "Frozen" },
    { id: "pantry", label: "Pantry" },
    { id: "snacks", label: "Snacks" },
    { id: "beverages", label: "Beverages" },
    { id: "household", label: "Household" },
    { id: "other", label: "Other" }
];

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const authForm = $("authForm");
const authError = $("authError");
const listSelector = $("listSelector");
const listView = $("listView");
const noListsView = $("noListsView");
const listTitle = $("listTitle");
const listEyebrow = $("listEyebrow");
const groceryForm = $("groceryForm");
const itemInput = $("itemInput");
const groceryList = $("groceryList");
const emptyMessage = $("emptyMessage");
const viewerNotice = $("viewerNotice");
const itemCount = $("itemCount");
const totalItemCount = $("totalItemCount");
const crossedOffCountLabel = $("crossedOffCount");
const profileMenu = document.querySelector(".profile-menu");
const toast = $("toast");

const listDialog = $("listDialog");
const memberList = $("memberList");
const listDialogError = $("listDialogError");
const adminDialog = $("adminDialog");
const adminUserList = $("adminUserList");
const adminError = $("adminError");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentUser = null;
let lists = [];
let activeList = null;
let items = [];
let itemsLoaded = false;
let eventSource = null;
let authMode = "login";
let removedItemExpirationTimer;
const pendingRequestIds = new Set();
const itemsToAnimateIn = new Set();
const itemsToAnimateRemoved = new Set();
// Set when a list is opened so the first full render staggers items in.
// Later renders (live updates, cross-offs) skip it so the cascade doesn't replay.
let staggerNextRender = false;

const LIST_FADE_MS = 140; // keep in sync with #listView transition in style.css
const SKELETON_ROWS = 4;
const MAX_STAGGER_STEPS = 10;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class ApiError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

async function api(path, { method = "GET", body, requestId } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (requestId) headers["X-Client-Request-Id"] = requestId;

    let response;
    try {
        response = await fetch(API_URL + path, {
            method,
            headers,
            credentials: "include",
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch {
        throw new ApiError("Can't reach the server. Check your connection and try again.", 0);
    }

    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
        if (response.status === 401 && currentUser && !path.startsWith("auth/")) {
            handleSignedOut("Your session ended. Please sign in again.");
        }
        if (response.status === 403 && path.startsWith("admin/")) handleLostAdminAccess();
        throw new ApiError(data?.error || `Request failed (${response.status})`, response.status);
    }
    return data;
}

// Small DOM builder: el("button", { className: "x", onclick }, "Text", childNode)
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([key, value]) => {
        if (value === undefined || value === null || value === false) return;
        if (key === "dataset") Object.assign(node.dataset, value);
        else if (key in node) node[key] = value;
        else node.setAttribute(key, value);
    });
    node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return node;
}

let toastTimer;
function showToast(message) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

function setFormError(form, message) {
    const target = form.querySelector(".form-error");
    if (target) target.textContent = message || "";
}

function formatElapsedTime(timestamp) {
    const elapsedHours = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 3600000));
    if (elapsedHours < 1) return "less than an hour ago";
    if (elapsedHours < 24) return `${elapsedHours} ${elapsedHours === 1 ? "hour" : "hours"} ago`;
    const elapsedDays = Math.floor(elapsedHours / 24);
    return `${elapsedDays} ${elapsedDays === 1 ? "day" : "days"} ago`;
}

function plural(count, word) {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Sign in / sign up / sign out
// ---------------------------------------------------------------------------

function setAuthMode(mode) {
    authMode = mode;
    const isRegister = mode === "register";
    $("authTitle").textContent = isRegister ? "Create an account" : "Sign in";
    $("authSubmit").textContent = isRegister ? "Create account" : "Sign in";
    $("authSwitchText").textContent = isRegister ? "Already have an account?" : "New here?";
    $("authSwitch").textContent = isRegister ? "Sign in" : "Create an account";
    $("displayNameField").hidden = !isRegister;
    authForm.elements.display_name.required = isRegister;
    authForm.elements.password.autocomplete = isRegister ? "new-password" : "current-password";
    authError.textContent = "";
}

$("authSwitch").addEventListener("click", () => {
    setAuthMode(authMode === "login" ? "register" : "login");
});

authForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = authForm.elements;
    const submit = $("authSubmit");
    authError.textContent = "";

    const body = { email: form.email.value.trim(), password: form.password.value };
    if (authMode === "register") {
        body.display_name = form.display_name.value.trim();
        if (!body.display_name) return void (authError.textContent = "Please enter your name.");
        if (body.password.length < 8) return void (authError.textContent = "Password must be at least 8 characters.");
    }

    submit.disabled = true;
    try {
        const { user } = await api(authMode === "register" ? "auth/register" : "auth/login", {
            method: "POST",
            body
        });
        authForm.reset();
        await setSignedIn(user);
    } catch (error) {
        authError.textContent = error.message;
    } finally {
        submit.disabled = false;
    }
});

async function setSignedIn(user) {
    currentUser = user;
    document.body.classList.remove("is-loading", "is-signed-out");
    document.body.classList.add("is-signed-in");
    renderProfile();
    try {
        await loadLists();
    } catch (error) {
        showToast(`Couldn't load your lists: ${error.message}`);
    }
}

function handleSignedOut(message = "") {
    currentUser = null;
    activeList = null;
    lists = [];
    items = [];
    eventSource?.close();
    eventSource = null;
    clearTimeout(removedItemExpirationTimer);
    document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
    document.body.classList.remove("is-loading", "is-signed-in");
    document.body.classList.add("is-signed-out");
    setAuthMode("login");
    authError.textContent = message;
}

async function signOut() {
    try {
        await api("auth/logout", { method: "POST" });
    } catch (error) {
        console.error("Sign out failed:", error);
    }
    handleSignedOut();
}

function renderProfile() {
    const name = currentUser.display_name || currentUser.email;
    $("profileName").textContent = name;
    $("profileEmail").textContent = currentUser.email;
    $("profileInitial").textContent = name.trim().charAt(0).toUpperCase();
    $("adminMenuButton").hidden = !currentUser.is_admin;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

async function loadLists(preferredListId = null) {
    const { lists: fetched } = await api("lists");
    lists = fetched;
    renderListSelector();

    if (lists.length === 0) {
        activeList = null;
        eventSource?.close();
        listView.hidden = true;
        noListsView.hidden = false;
        return;
    }

    const wantedId = preferredListId || activeList?.id || localStorage.getItem(ACTIVE_LIST_KEY);
    const next = lists.find((list) => list.id === wantedId) || lists[0];
    await openList(next.id);
}

function renderListSelector() {
    listSelector.replaceChildren(...lists.map((list) => el("option", {
        value: list.id,
        textContent: list.role === "owner" ? list.name : `${list.name} (shared)`
    })));
    listSelector.disabled = lists.length === 0;
    if (activeList) listSelector.value = activeList.id;
}

async function openList(listId) {
    const list = lists.find((candidate) => candidate.id === listId);
    if (!list) return;

    const isSameList = activeList?.id === listId;
    const isSwitching = !isSameList && activeList !== null && !listView.hidden;
    activeList = list;
    localStorage.setItem(ACTIVE_LIST_KEY, listId);
    listSelector.value = listId;
    noListsView.hidden = true;

    if (!isSameList) {
        // Crossfade: fade the old list out before swapping in the new one.
        if (isSwitching && !reducedMotion.matches) {
            listView.classList.add("is-leaving");
            await new Promise((resolve) => setTimeout(resolve, LIST_FADE_MS));
            if (activeList?.id !== listId) return; // switched again during the fade
        }
        items = [];
        itemsLoaded = false;
        staggerNextRender = true;
        renderItems(); // shows the skeleton
        connectEvents(listId);
    }
    listView.hidden = false;
    listView.classList.remove("is-leaving");
    await refreshItems();
}

listSelector.addEventListener("change", () => {
    openList(listSelector.value).catch((error) => showToast(error.message));
});

function renderListHeading() {
    listTitle.textContent = activeList.name;

    const others = activeList.member_count - 1;
    if (activeList.role === "owner") {
        listEyebrow.textContent = others > 0
            ? `SHARED WITH ${others} ${others === 1 ? "PERSON" : "PEOPLE"}`
            : "YOUR SHOPPING SPACE";
    } else {
        listEyebrow.textContent = `SHARED BY ${(activeList.owner_name || "another member").toUpperCase()}`;
    }

    const canEdit = activeList.role !== "viewer";
    groceryForm.hidden = !canEdit;
    viewerNotice.hidden = canEdit;
    $("manageListButton").textContent = activeList.role === "owner" ? "Share & manage" : "List details";
}

// Re-fetches list metadata (name, member counts) without reloading items.
async function refreshListMetadata() {
    const { lists: fetched } = await api("lists");
    lists = fetched;
    const stillThere = activeList && lists.find((list) => list.id === activeList.id);
    if (!stillThere) return loadLists();
    activeList = stillThere;
    renderListSelector();
    renderListHeading();
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

function normalizeItem(apiItem) {
    return {
        id: apiItem.id,
        listId: apiItem.list_id,
        name: apiItem.name.trim(),
        category: apiItem.category || null,
        created_at: apiItem.created_at || null,
        removed_at: apiItem.removed_at || null,
        added_by_name: apiItem.added_by_name || null,
        removed_by_name: apiItem.removed_by_name || null
    };
}

async function refreshItems() {
    if (!activeList) return;
    const listId = activeList.id;
    const result = await api(`lists/${listId}/items`);
    if (activeList?.id !== listId) return; // switched lists while loading

    if (result.role && result.role !== activeList.role) activeList.role = result.role;
    const pendingItems = items.filter((item) => item.pending);
    items = result.items.map(normalizeItem).filter((item) => item.name).concat(pendingItems);
    itemsLoaded = true;
    renderItems();
}

function renderSkeleton() {
    groceryList.setAttribute("aria-busy", "true");
    for (let index = 0; index < SKELETON_ROWS; index += 1) {
        groceryList.appendChild(el("li", {
            className: "grocery-item skeleton-item",
            ariaHidden: "true",
            style: `--skeleton-index: ${index}`
        },
            el("div", { className: "item-details" },
                el("span", { className: "skeleton-bar skeleton-name" }),
                el("span", { className: "skeleton-bar skeleton-meta" })
            ),
            el("span", { className: "skeleton-bar skeleton-button" })
        ));
    }
}

function renderItems() {
    groceryList.replaceChildren();
    groceryList.removeAttribute("aria-busy");
    if (!activeList) return;
    renderListHeading();

    if (!itemsLoaded && items.length === 0) {
        renderSkeleton();
        emptyMessage.style.display = "none";
        return;
    }

    const stagger = staggerNextRender && itemsLoaded;
    if (itemsLoaded) staggerNextRender = false;

    const crossedOff = items.filter((item) => item.removed_at).length;
    totalItemCount.textContent = items.length;
    crossedOffCountLabel.textContent = crossedOff;
    itemCount.setAttribute("aria-label", `${plural(items.length, "total item")}, ${crossedOff} crossed off`);

    const canEdit = activeList.role !== "viewer";

    // Items still to buy, grouped by section in store order. Items still being added (no
    // section yet) follow, then everything crossed off.
    const toBuy = items.filter((item) => !item.removed_at);
    const crossedOffItems = items.filter((item) => item.removed_at);
    const groups = CATEGORIES
        .map((category) => ({ label: category.label, items: toBuy.filter((item) => item.category === category.id) }))
        .concat({ label: null, items: toBuy.filter((item) => !CATEGORIES.some((category) => category.id === item.category)) })
        .concat({ label: "Crossed off", items: crossedOffItems, crossedOff: true });

    let index = 0;
    groups.filter((group) => group.items.length > 0).forEach((group) => {
        if (group.label) {
            const heading = el("li", {
                className: `category-heading${group.crossedOff ? " is-crossed-off" : ""}`,
                role: "presentation"
            },
                el("h2", { textContent: group.label }),
                el("span", { className: "category-count", textContent: group.items.length, ariaHidden: "true" })
            );
            if (stagger) {
                heading.classList.add("is-loading-in");
                heading.style.setProperty("--stagger-index", Math.min(index, MAX_STAGGER_STEPS));
            }
            groceryList.appendChild(heading);
        }
        group.items.forEach((item) => {
            groceryList.appendChild(renderItem(item, index, { stagger, canEdit }));
            index += 1;
        });
    });

    emptyMessage.textContent = itemsLoaded ? "This list is empty." : "Loading…";
    emptyMessage.style.display = items.length === 0 ? "block" : "none";
    scheduleRemovedItemExpiration();
}

function renderItem(item, index, { stagger, canEdit }) {
    const listItem = el("li", { className: "grocery-item", dataset: { itemId: item.id || "" } });
    if (stagger) {
        listItem.classList.add("is-loading-in");
        listItem.style.setProperty("--stagger-index", Math.min(index, MAX_STAGGER_STEPS));
    } else if (itemsToAnimateIn.has(item)) {
        listItem.classList.add("is-entering");
        requestAnimationFrame(() => itemsToAnimateIn.delete(item));
    }
    if (itemsToAnimateRemoved.has(item)) {
        listItem.classList.add("is-crossing-off");
        requestAnimationFrame(() => itemsToAnimateRemoved.delete(item));
    }

    const meta = el("p", { className: "item-meta" });
    if (item.removed_at) {
        listItem.classList.add("is-removed");
        meta.append(`Crossed off by ${item.removed_by_name || "a former member"}`);
    } else {
        meta.append(`Added by ${item.added_by_name || "a former member"}`);
        if (item.created_at && Number.isFinite(Date.parse(item.created_at))) {
            meta.append(" · ", el("time", {
                className: "item-added-time",
                dateTime: item.created_at,
                title: `Added ${new Date(item.created_at).toLocaleString()}`,
                textContent: formatElapsedTime(item.created_at)
            }));
        }
        if (canEdit && item.id && !item.pending) meta.append(" · ", renderCategoryPicker(item));
    }

    const details = el("div", { className: "item-details" },
        el("span", {
            className: "item-name",
            textContent: item.name,
            title: item.removed_at ? `Removed ${new Date(item.removed_at).toLocaleString()}` : undefined
        }),
        meta
    );

    listItem.append(details);
    if (canEdit) {
        const removeButton = el("button", {
            type: "button",
            className: "remove-btn",
            textContent: item.removed_at ? "Removed" : "Remove",
            disabled: item.pending === true || Boolean(item.removed_at)
        });
        removeButton.addEventListener("click", () => removeItem(item, removeButton));
        listItem.append(removeButton);
    }
    return listItem;
}

// A small "Produce ▾" menu in the item's meta line for moving it to another section.
function renderCategoryPicker(item) {
    const select = el("select", {
        className: "category-select",
        ariaLabel: `Section for ${item.name}`,
        title: "Move to another section"
    }, ...CATEGORIES.map((category) => el("option", { value: category.id, textContent: category.label })));
    select.value = item.category;
    select.addEventListener("change", () => changeCategory(item, select.value));
    return el("span", { className: "category-picker" }, select);
}

async function changeCategory(item, category) {
    if (!item.id || !activeList || item.category === category) return;
    const previous = item.category;
    const requestId = crypto.randomUUID();
    pendingRequestIds.add(requestId);
    item.category = category;
    itemsToAnimateIn.add(item);
    renderItems();

    try {
        const result = await api(`lists/${activeList.id}/items/${encodeURIComponent(item.id)}`, {
            method: "PATCH",
            body: { category },
            requestId
        });
        Object.assign(item, normalizeItem(result.item));
        renderItems();
    } catch (error) {
        item.category = previous;
        renderItems();
        showToast(`Couldn't move "${item.name}": ${error.message}`);
    } finally {
        pendingRequestIds.delete(requestId);
    }
}

groceryForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = itemInput.value.trim();
    if (!name || !activeList) return;

    const listId = activeList.id;
    const requestId = crypto.randomUUID();
    const item = {
        id: null,
        listId,
        name,
        created_at: new Date().toISOString(),
        added_by_name: currentUser.display_name,
        pending: true,
        requestId
    };
    pendingRequestIds.add(requestId);
    itemsToAnimateIn.add(item);
    items.push(item);
    renderItems();
    itemInput.value = "";
    itemInput.focus();

    try {
        const result = await api(`lists/${listId}/items`, { method: "POST", body: { name }, requestId });
        upsertItem(result.item, requestId);
    } catch (error) {
        const index = items.indexOf(item);
        if (index !== -1) items.splice(index, 1);
        renderItems();
        showToast(`Couldn't add "${name}": ${error.message}`);
    } finally {
        pendingRequestIds.delete(requestId);
    }
});

async function removeItem(item, button) {
    if (!item.id || !activeList) return;
    button.disabled = true;
    const requestId = crypto.randomUUID();
    pendingRequestIds.add(requestId);

    try {
        const result = await api(`lists/${activeList.id}/items/${encodeURIComponent(item.id)}`, {
            method: "DELETE",
            requestId
        });
        markItemRemoved(result.item, item);
    } catch (error) {
        button.disabled = false;
        showToast(`Couldn't remove "${item.name}": ${error.message}`);
    } finally {
        pendingRequestIds.delete(requestId);
    }
}

function upsertItem(apiItem, requestId = null) {
    if (!activeList || apiItem.list_id !== activeList.id) return;
    const incoming = normalizeItem(apiItem);
    const existing = items.find((item) => item.id === incoming.id);
    const pending = requestId ? items.find((item) => item.requestId === requestId) : null;

    if (existing && pending && existing !== pending) {
        items.splice(items.indexOf(pending), 1);
    }
    const target = existing || pending;
    if (target) {
        if (target.category !== incoming.category) itemsToAnimateIn.add(target);
        Object.assign(target, incoming, { pending: false });
        delete target.requestId;
    } else {
        itemsToAnimateIn.add(incoming);
        items.push(incoming);
    }
    renderItems();
}

function markItemRemoved(apiItem, knownItem = null) {
    const target = knownItem || items.find((item) => item.id === apiItem.id);
    if (!target) return;
    Object.assign(target, normalizeItem(apiItem));
    itemsToAnimateRemoved.add(target);
    renderItems();
}

// Crossed-off items disappear 24h after removal; refresh when the next one expires.
function scheduleRemovedItemExpiration() {
    clearTimeout(removedItemExpirationTimer);
    const expiryTimes = items
        .filter((item) => item.removed_at)
        .map((item) => Date.parse(item.removed_at) + REMOVED_ITEM_RETENTION_MS)
        .filter(Number.isFinite);
    if (expiryTimes.length === 0) return;

    removedItemExpirationTimer = setTimeout(() => {
        refreshItems().catch((error) => console.error("Unable to refresh expired items:", error));
    }, Math.max(0, Math.min(...expiryTimes) - Date.now()));
}

setInterval(() => {
    document.querySelectorAll(".item-added-time").forEach((label) => {
        label.textContent = formatElapsedTime(label.dateTime);
    });
}, 60000);

// ---------------------------------------------------------------------------
// Live updates (server-sent events, one stream for the open list)
// ---------------------------------------------------------------------------

let reconnectCheckTimer;

function connectEvents(listId) {
    eventSource?.close();
    clearTimeout(reconnectCheckTimer);

    const source = new EventSource(`${API_URL}lists/${listId}/events`, { withCredentials: true });
    eventSource = source;

    source.addEventListener("open", () => {
        refreshItems().catch((error) => console.error("Unable to refresh items after reconnecting:", error));
    });

    source.addEventListener("list-changed", (event) => {
        try {
            handleListChange(JSON.parse(event.data));
        } catch (error) {
            console.error("Unable to process list update:", error);
        }
    });

    // The browser retries dropped connections by itself. It gives up (CLOSED) when the
    // server refuses, e.g. we were removed from the list or signed out, so re-check then.
    source.addEventListener("error", () => {
        if (source.readyState !== EventSource.CLOSED || eventSource !== source) return;
        reconnectCheckTimer = setTimeout(async () => {
            if (!currentUser || eventSource !== source) return;
            try {
                const { user } = await api("auth/me");
                if (!user) return handleSignedOut("Your session ended. Please sign in again.");
                const stillMember = (await api("lists")).lists.some((list) => list.id === listId);
                if (stillMember) connectEvents(listId);
                else loadLists();
            } catch (error) {
                console.error("Unable to re-check list access:", error);
            }
        }, 3000);
    });
}

function handleListChange(change) {
    if (!activeList || change.listId !== activeList.id) return;
    if (change.requestId && pendingRequestIds.has(change.requestId)) return;

    switch (change.type) {
        case "created":
        case "updated":
            upsertItem(change.item, change.requestId);
            break;
        case "removed":
            markItemRemoved(change.item);
            break;
        case "list-updated":
            activeList.name = change.name;
            renderListSelector();
            renderListHeading();
            break;
        case "list-deleted":
            showToast(`"${activeList.name}" was deleted by its owner.`);
            activeList = null;
            loadLists().catch((error) => showToast(error.message));
            break;
        case "members-changed":
            if (change.removedUserId === currentUser.id) {
                showToast(`You no longer have access to "${activeList.name}".`);
                activeList = null;
                loadLists().catch((error) => showToast(error.message));
            } else {
                refreshListMetadata().catch((error) => console.error(error));
                if (listDialog.open) loadMembers();
            }
            break;
        default:
            break;
    }
}

// ---------------------------------------------------------------------------
// New list dialog
// ---------------------------------------------------------------------------

function openNewListDialog() {
    const form = $("newListForm");
    form.reset();
    setFormError(form, "");
    $("newListDialog").showModal();
}

$("newListButton").addEventListener("click", openNewListDialog);
$("firstListButton").addEventListener("click", openNewListDialog);

$("newListForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const name = form.elements.name.value.trim();
    if (!name) return;

    try {
        const { list } = await api("lists", { method: "POST", body: { name } });
        $("newListDialog").close();
        await loadLists(list.id);
        showToast(`Created "${list.name}".`);
    } catch (error) {
        setFormError(form, error.message);
    }
});

// ---------------------------------------------------------------------------
// Share & manage dialog
// ---------------------------------------------------------------------------

$("manageListButton").addEventListener("click", () => {
    if (!activeList) return;
    const isOwner = activeList.role === "owner";
    listDialog.classList.toggle("is-owner", isOwner);
    $("listDialogTitle").textContent = activeList.name;
    $("renameListForm").elements.name.value = activeList.name;
    $("addMemberForm").reset();
    listDialogError.textContent = "";
    memberList.replaceChildren(el("li", { className: "muted small", textContent: "Loading…" }));
    listDialog.showModal();
    loadMembers();
});

async function loadMembers() {
    if (!activeList) return;
    try {
        const { members } = await api(`lists/${activeList.id}/members`);
        renderMembers(members);
    } catch (error) {
        listDialogError.textContent = error.message;
    }
}

function renderMembers(members) {
    const isOwner = activeList.role === "owner";
    memberList.replaceChildren(...members.map((member) => {
        const isMe = member.user_id === currentUser.id;
        const who = el("div", { className: "member-who" },
            el("strong", { textContent: `${member.display_name || member.email}${isMe ? " (you)" : ""}` }),
            el("span", { className: "muted small", textContent: member.email })
        );

        let access;
        if (member.role === "owner") {
            access = el("span", { className: "role-badge", textContent: "Owner" });
        } else if (isOwner) {
            access = el("select", { ariaLabel: `Access for ${member.email}` },
                el("option", { value: "editor", textContent: "Can edit", selected: member.role === "editor" }),
                el("option", { value: "viewer", textContent: "Can view", selected: member.role === "viewer" })
            );
            access.addEventListener("change", () => updateMemberRole(member, access.value));
        } else {
            access = el("span", { className: "role-badge", textContent: member.role === "editor" ? "Can edit" : "Can view" });
        }

        const remove = isOwner && member.role !== "owner"
            ? el("button", { type: "button", className: "remove-btn", textContent: "Remove", onclick: () => removeMember(member) })
            : null;

        return el("li", { className: "member-row" }, who, access, remove);
    }));
}

async function updateMemberRole(member, role) {
    listDialogError.textContent = "";
    try {
        const { members } = await api(`lists/${activeList.id}/members/${member.user_id}`, {
            method: "PATCH",
            body: { role }
        });
        renderMembers(members);
    } catch (error) {
        listDialogError.textContent = error.message;
        loadMembers();
    }
}

async function removeMember(member) {
    if (!confirm(`Remove ${member.display_name || member.email} from "${activeList.name}"?`)) return;
    listDialogError.textContent = "";
    try {
        await api(`lists/${activeList.id}/members/${member.user_id}`, { method: "DELETE" });
        await loadMembers();
        await refreshListMetadata();
    } catch (error) {
        listDialogError.textContent = error.message;
    }
}

$("addMemberForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    listDialogError.textContent = "";
    try {
        const { members } = await api(`lists/${activeList.id}/members`, {
            method: "POST",
            body: { email: form.elements.email.value.trim(), role: form.elements.role.value }
        });
        renderMembers(members);
        form.reset();
        await refreshListMetadata();
    } catch (error) {
        listDialogError.textContent = error.message;
    }
});

$("renameListForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = event.currentTarget.elements.name.value.trim();
    if (!name) return;
    listDialogError.textContent = "";
    try {
        const { list } = await api(`lists/${activeList.id}`, { method: "PATCH", body: { name } });
        activeList.name = list.name;
        $("listDialogTitle").textContent = list.name;
        renderListSelector();
        renderListHeading();
        showToast("List renamed.");
    } catch (error) {
        listDialogError.textContent = error.message;
    }
});

$("deleteListButton").addEventListener("click", async () => {
    if (!confirm(`Delete "${activeList.name}" and all its items for everyone on it? This can't be undone.`)) return;
    try {
        const name = activeList.name;
        await api(`lists/${activeList.id}`, { method: "DELETE" });
        listDialog.close();
        activeList = null;
        await loadLists();
        showToast(`Deleted "${name}".`);
    } catch (error) {
        listDialogError.textContent = error.message;
    }
});

$("leaveListButton").addEventListener("click", async () => {
    if (!confirm(`Leave "${activeList.name}"? You'll need the owner to add you again.`)) return;
    try {
        const name = activeList.name;
        await api(`lists/${activeList.id}/members/${currentUser.id}`, { method: "DELETE" });
        listDialog.close();
        activeList = null;
        await loadLists();
        showToast(`You left "${name}".`);
    } catch (error) {
        listDialogError.textContent = error.message;
    }
});

// ---------------------------------------------------------------------------
// Account settings dialog
// ---------------------------------------------------------------------------

function openAccountDialog() {
    const form = $("accountForm");
    form.reset();
    form.elements.display_name.value = currentUser.display_name || "";
    form.elements.email.value = currentUser.email;
    setFormError(form, "");
    $("accountDialog").showModal();
}

$("accountForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = form.elements;
    const body = { display_name: fields.display_name.value.trim() };

    if (fields.new_password.value) {
        if (fields.new_password.value.length < 8) {
            return setFormError(form, "New password must be at least 8 characters.");
        }
        body.current_password = fields.current_password.value;
        body.new_password = fields.new_password.value;
    }

    try {
        const { user } = await api("auth/me", { method: "PATCH", body });
        currentUser = user;
        renderProfile();
        $("accountDialog").close();
        showToast(body.new_password ? "Name and password saved." : "Saved.");
        refreshItems().catch(() => {});
    } catch (error) {
        setFormError(form, error.message);
    }
});

// ---------------------------------------------------------------------------
// Admin dialog
// ---------------------------------------------------------------------------

const ADMIN_PAGE_SIZE = 25;
const ACTIVITY_PAGE_SIZE = 20;
const adminSearchForm = $("adminSearchForm");
const adminState = { search: "", filter: "all", offset: 0, total: 0 };
const adminLoaded = { users: false };
const expandedAdminUserIds = new Set();
let adminSearchTimer;
let adminRequestNumber = 0;
let analyticsRequestNumber = 0;
let activityRequestNumber = 0;
let activityOffset = 0;

// Another admin removed our admin access (any admin request now answers 403).
function handleLostAdminAccess() {
    if (!currentUser?.is_admin) return;
    currentUser.is_admin = false;
    $("adminMenuButton").hidden = true;
    if (confirmDialog.open) confirmDialog.close();
    if (adminDialog.open) adminDialog.close();
    showToast("Your admin access was removed by another admin.");
}

// ---------------------------------------------------------------------------
// Confirmation dialog (for changes that are hard to undo)
// ---------------------------------------------------------------------------

const confirmDialog = $("confirmDialog");

// `body` is a string, a node, or a list of them. Resolves true when confirmed.
function confirmAction({ title, body, confirmLabel, danger = false }) {
    $("confirmTitle").textContent = title;
    $("confirmBody").replaceChildren(...[].concat(body).map((part) =>
        typeof part === "string" ? el("p", { textContent: part }) : part));
    const confirmButton = $("confirmButton");
    confirmButton.textContent = confirmLabel;
    confirmButton.className = danger ? "danger-btn" : "";
    confirmDialog.returnValue = "";
    confirmDialog.showModal();
    // Destructive actions start on Cancel so a stray Enter doesn't confirm them.
    (danger ? confirmDialog.querySelector('button[value="cancel"]') : confirmButton).focus();
    return new Promise((resolve) => {
        confirmDialog.addEventListener("close", () => resolve(confirmDialog.returnValue === "confirm"), { once: true });
    });
}

// ---------------------------------------------------------------------------
// Admin dialog: tabs
// ---------------------------------------------------------------------------

const adminTabs = [...document.querySelectorAll("[data-admin-tab]")];

function setAdminTab(name, { focus = false } = {}) {
    adminTabs.forEach((tab) => {
        const selected = tab.dataset.adminTab === name;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        $(tab.getAttribute("aria-controls")).hidden = !selected;
        if (selected && focus) tab.focus();
    });
    adminError.textContent = "";
    if (name === "users" && !adminLoaded.users) loadAdminUsers();
    if (name === "activity") loadActivity({ reset: true });
}

adminTabs.forEach((tab, index) => {
    tab.addEventListener("click", () => setAdminTab(tab.dataset.adminTab));
    tab.addEventListener("keydown", (event) => {
        const targets = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: adminTabs.length - 1 };
        if (!(event.key in targets)) return;
        event.preventDefault();
        const next = adminTabs[(targets[event.key] + adminTabs.length) % adminTabs.length];
        setAdminTab(next.dataset.adminTab, { focus: true });
    });
});

async function openAdminDialog() {
    adminError.textContent = "";
    adminSearchForm.reset();
    Object.assign(adminState, { search: "", filter: "all", offset: 0 });
    adminLoaded.users = false;
    expandedAdminUserIds.clear();
    adminUserList.replaceChildren(el("li", { className: "muted small", textContent: "Loading…" }));
    setAdminTab("overview");
    adminDialog.showModal();
    await Promise.all([loadAdminStats(), loadAnalytics()]);
}

// ---------------------------------------------------------------------------
// Overview: numbers and usage charts
// ---------------------------------------------------------------------------

async function loadAdminStats() {
    try {
        const { stats } = await api("admin/stats");
        const tile = (label, value, detail) => el("div", { className: "stat-tile" },
            el("dt", { textContent: label }),
            el("dd", { className: "stat-value", textContent: value.toLocaleString() }),
            detail ? el("dd", { className: "stat-detail", textContent: detail }) : null
        );
        $("adminStats").replaceChildren(
            tile("Users", stats.users, `${stats.new_users_7d} new this week`),
            tile("Active (24 h)", stats.active_1d),
            tile("Active (7 days)", stats.active_7d),
            tile("Active (30 days)", stats.active_30d),
            tile("Lists", stats.lists, `${stats.shared_lists} shared`),
            tile("Open items", stats.open_items),
            tile("Admins", stats.admins),
            tile("Disabled", stats.disabled_users)
        );
    } catch (error) {
        adminError.textContent = error.message;
    }
}

const CHART_SERIES = [
    { key: "active_users", label: "Active users", total: (n) => `${n.toLocaleString()} ${n === 1 ? "person" : "people"}` },
    { key: "signups", label: "Sign-ups" },
    { key: "items_added", label: "Items added" },
    { key: "items_crossed_off", label: "Items crossed off" }
];
const SECTION_LABELS = { ...Object.fromEntries(CATEGORIES.map((category) => [category.id, category.label])), unknown: "Not recorded" };

async function loadAnalytics() {
    const requestNumber = ++analyticsRequestNumber;
    const body = $("analyticsBody");
    const params = new URLSearchParams({
        days: $("analyticsRange").value,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    });
    // Keep the previous charts on screen (dimmed) while the new range loads.
    body.classList.add("is-refreshing");
    try {
        const data = await api(`admin/analytics?${params}`);
        if (requestNumber !== analyticsRequestNumber) return;
        renderAnalytics(data);
    } catch (error) {
        if (requestNumber === analyticsRequestNumber) adminError.textContent = error.message;
    } finally {
        if (requestNumber === analyticsRequestNumber) body.classList.remove("is-refreshing");
    }
}

$("analyticsRange").addEventListener("change", loadAnalytics);

// Bucket starts arrive as local "YYYY-MM-DD" dates.
function parseLocalDate(value) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day);
}

function formatBucket(start, unit, { long = false } = {}) {
    const date = parseLocalDate(start);
    const options = long && unit === "day"
        ? { weekday: "short", month: "short", day: "numeric" }
        : { month: "short", day: "numeric" };
    const text = date.toLocaleDateString(undefined, options);
    return unit === "week" && long ? `Week of ${text}` : text;
}

function renderAnalytics(data) {
    const cadence = data.unit === "week" ? "weekly" : "daily";
    $("analyticsCharts").replaceChildren(...CHART_SERIES.map((series) => {
        const total = data.totals[series.key];
        const tooltip = el("div", { className: "chart-tooltip", hidden: true, ariaHidden: "true" });
        return el("figure", { className: "chart-card" },
            el("figcaption", {},
                el("span", { className: "chart-title", textContent: series.label }),
                el("span", { className: "chart-total", textContent: series.total ? series.total(total) : total.toLocaleString() })
            ),
            renderColumnChart(data, series, tooltip, cadence),
            tooltip
        );
    }));
    renderSectionBars(data.sections);
    renderAnalyticsTable(data);
}

const SVG_NS = "http://www.w3.org/2000/svg";
const CHART = { width: 300, height: 132, left: 28, right: 6, top: 10, bottom: 22 };

function svgEl(tag, attributes = {}, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    Object.entries(attributes).forEach(([name, value]) => {
        if (value !== undefined && value !== null) node.setAttribute(name, value);
    });
    node.append(...children);
    return node;
}

// The axis top: the data's maximum rounded up to 1, 2 or 5 times a power of ten.
function niceMax(value) {
    if (value <= 1) return 1;
    const magnitude = 10 ** Math.floor(Math.log10(value));
    return [1, 2, 5, 10].find((step) => step * magnitude >= value) * magnitude;
}

// One measure over time as columns. Hovering a column shows its date and value; the same
// numbers are in the table view for keyboard and screen reader users.
function renderColumnChart(data, series, tooltip, cadence) {
    const buckets = data.series;
    const values = buckets.map((bucket) => bucket[series.key]);
    const max = niceMax(Math.max(...values));
    const plotWidth = CHART.width - CHART.left - CHART.right;
    const plotHeight = CHART.height - CHART.top - CHART.bottom;
    const baseline = CHART.top + plotHeight;
    const slot = plotWidth / buckets.length;
    const barWidth = Math.min(24, Math.max(1, slot - 2)); // at least a 2px gap between columns
    const y = (value) => baseline - (value / max) * plotHeight;

    const peak = Math.max(...values);
    const peakBucket = buckets[values.indexOf(peak)];
    const svg = svgEl("svg", {
        viewBox: `0 0 ${CHART.width} ${CHART.height}`,
        class: "column-chart",
        role: "img",
        "aria-label": `${series.label}, ${cadence}. ${peak > 0
            ? `Highest: ${peak.toLocaleString()} on ${formatBucket(peakBucket.start, data.unit, { long: true })}.`
            : "None in this period."}`
    });

    const ticks = max % 2 === 0 ? [0, max / 2, max] : [0, max];
    ticks.forEach((tick) => {
        svg.append(
            svgEl("line", { x1: CHART.left, x2: CHART.width - CHART.right, y1: y(tick), y2: y(tick), class: tick === 0 ? "chart-baseline" : "chart-gridline" }),
            svgEl("text", { x: CHART.left - 6, y: y(tick), class: "chart-tick", "text-anchor": "end", "dominant-baseline": "middle" }, tick.toLocaleString())
        );
    });
    svg.append(
        svgEl("text", { x: CHART.left, y: CHART.height - 5, class: "chart-tick", "text-anchor": "start" }, formatBucket(buckets[0].start, data.unit)),
        svgEl("text", { x: CHART.width - CHART.right, y: CHART.height - 5, class: "chart-tick", "text-anchor": "end" }, formatBucket(buckets.at(-1).start, data.unit))
    );

    buckets.forEach((bucket, index) => {
        const value = bucket[series.key];
        const center = CHART.left + slot * index + slot / 2;
        const column = svgEl("g", { class: "chart-column" });
        if (value > 0) {
            // 4px rounded top, square at the baseline.
            const top = y(value);
            const left = center - barWidth / 2;
            const radius = Math.min(4, barWidth / 2, baseline - top);
            column.append(svgEl("path", {
                class: "chart-bar",
                d: `M${left},${baseline} V${top + radius} A${radius},${radius} 0 0 1 ${left + radius},${top}`
                    + ` H${left + barWidth - radius} A${radius},${radius} 0 0 1 ${left + barWidth},${top + radius} V${baseline} Z`
            }));
        }
        // The whole slot is the hover target, not just the painted column.
        column.append(svgEl("rect", { class: "chart-hit", x: CHART.left + slot * index, y: CHART.top, width: slot, height: plotHeight }));
        column.addEventListener("pointerenter", () => {
            tooltip.replaceChildren(
                el("strong", { textContent: value.toLocaleString() }),
                el("span", { textContent: formatBucket(bucket.start, data.unit, { long: true }) })
            );
            tooltip.style.left = `${Math.min(88, Math.max(12, (center / CHART.width) * 100))}%`;
            tooltip.hidden = false;
        });
        svg.append(column);
    });
    svg.addEventListener("pointerleave", () => { tooltip.hidden = true; });
    return svg;
}

// Items added per grocery section: a bar per section, largest first, value at the bar's end.
function renderSectionBars(sections) {
    const container = $("analyticsSections");
    if (sections.length === 0) {
        container.replaceChildren(el("p", { className: "small muted", textContent: "No items were added in this period." }));
        return;
    }
    const sorted = [...sections].sort((a, b) =>
        (a.category === "unknown") - (b.category === "unknown") || b.items - a.items);
    const max = Math.max(...sorted.map((section) => section.items));
    container.replaceChildren(...sorted.map((section) => el("div", { className: "section-bar-row" },
        el("span", { className: "section-bar-label", textContent: SECTION_LABELS[section.category] || section.category }),
        el("span", { className: "section-bar-track" },
            el("span", { className: "section-bar", style: `width: calc((100% - 48px) * ${section.items / max})` }),
            el("span", { className: "section-bar-value", textContent: section.items.toLocaleString() })
        )
    )));
}

function renderAnalyticsTable(data) {
    const headerCells = [data.unit === "week" ? "Week of" : "Date", ...CHART_SERIES.map((series) => series.label)];
    const row = (cells, tag = "td") => el("tr", {}, ...cells.map((cell, index) =>
        el(index === 0 && tag === "td" ? "th" : tag, { scope: index === 0 && tag === "td" ? "row" : undefined, textContent: cell })));
    $("analyticsTable").replaceChildren(el("table", { className: "data-table" },
        el("thead", {}, row(headerCells, "th")),
        el("tbody", {}, ...[...data.series].reverse().map((bucket) =>
            row([formatBucket(bucket.start, data.unit, { long: data.unit === "day" }), ...CHART_SERIES.map((series) => bucket[series.key].toLocaleString())]))),
        el("tfoot", {}, row(["Whole period", ...CHART_SERIES.map((series) => data.totals[series.key].toLocaleString())]))
    ));
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

async function loadAdminUsers() {
    const requestNumber = ++adminRequestNumber;
    const params = new URLSearchParams({
        search: adminState.search,
        filter: adminState.filter,
        limit: ADMIN_PAGE_SIZE,
        offset: adminState.offset
    });

    try {
        const { users, total } = await api(`admin/users?${params}`);
        if (requestNumber !== adminRequestNumber) return; // a newer search is in flight

        // Deleting the last user on a page: step back a page.
        if (users.length === 0 && total > 0 && adminState.offset > 0) {
            adminState.offset = Math.max(0, adminState.offset - ADMIN_PAGE_SIZE);
            return loadAdminUsers();
        }

        adminLoaded.users = true;
        adminState.total = total;
        adminUserList.replaceChildren(...(users.length
            ? users.map(renderAdminUser)
            : [el("li", { className: "muted small admin-empty", textContent: "No users match your search." })]));
        renderAdminPager(users.length);
    } catch (error) {
        if (requestNumber === adminRequestNumber) adminError.textContent = error.message;
    }
}

function renderAdminPager(shownCount) {
    const { offset, total } = adminState;
    const filtered = adminState.search || adminState.filter !== "all";
    $("adminResultCount").textContent = total === 0
        ? ""
        : `Showing ${offset + 1}–${offset + shownCount} of ${plural(total, filtered ? "matching user" : "user")}`;
    $("adminPager").hidden = total <= ADMIN_PAGE_SIZE;
    $("adminPrevPage").disabled = offset === 0;
    $("adminNextPage").disabled = offset + shownCount >= total;
}

// Search as you type (debounced), filter immediately.
adminSearchForm.addEventListener("input", (event) => {
    clearTimeout(adminSearchTimer);
    const delay = event.target.name === "search" ? 250 : 0;
    adminSearchTimer = setTimeout(() => {
        adminState.search = adminSearchForm.elements.search.value.trim();
        adminState.filter = adminSearchForm.elements.filter.value;
        adminState.offset = 0;
        adminError.textContent = "";
        loadAdminUsers();
    }, delay);
});
adminSearchForm.addEventListener("submit", (event) => event.preventDefault());

$("adminPrevPage").addEventListener("click", () => {
    adminState.offset = Math.max(0, adminState.offset - ADMIN_PAGE_SIZE);
    loadAdminUsers();
});
$("adminNextPage").addEventListener("click", () => {
    adminState.offset += ADMIN_PAGE_SIZE;
    loadAdminUsers();
});

// Redraws one user's row after a change, keeping anything typed but not yet saved in that
// row (and keyboard focus), so other rows and unsaved edits are left alone.
function replaceAdminUserRow(user) {
    const current = adminUserList.querySelector(`li[data-user-id="${user.id}"]`);
    if (!current) return;
    const next = renderAdminUser(user);
    current.querySelectorAll("input[data-key]").forEach((input) => {
        const target = next.querySelector(`input[data-key="${input.dataset.key}"]`);
        if (target && input.type !== "checkbox" && input.value !== input.defaultValue) target.value = input.value;
    });
    const focusKey = current.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    current.replaceWith(next);
    if (focusKey) next.querySelector(`[data-key="${focusKey}"]`)?.focus();
}

// Saves a change to one user, then redraws just that row and refreshes the overview numbers.
async function adminUpdate(user, body, successMessage, rowError) {
    rowError.textContent = "";
    try {
        const { user: updated } = await api(`admin/users/${user.id}`, { method: "PATCH", body });
        if (updated.id === currentUser.id) {
            currentUser = { ...currentUser, ...updated };
            renderProfile();
        }
        showToast(successMessage);
        replaceAdminUserRow({ ...user, ...updated });
        loadAdminStats();
        return updated;
    } catch (error) {
        rowError.textContent = error.message;
        return null;
    }
}

function lastActiveText(user) {
    return user.last_seen_at ? `Active ${formatElapsedTime(user.last_seen_at)}` : "No activity recorded";
}

function renderAdminUser(user) {
    const isMe = user.id === currentUser.id;
    const name = user.display_name || user.email;
    const rowError = el("p", { className: "form-error", role: "alert" });

    const nameInput = el("input", { type: "text", defaultValue: user.display_name || "", maxLength: 50, ariaLabel: "Name", dataset: { key: "name" } });
    const emailInput = el("input", { type: "email", defaultValue: user.email, ariaLabel: "Email", dataset: { key: "email" } });
    const detailsForm = el("form", { className: "inline-form" },
        el("label", { className: "grow" }, el("span", { className: "small muted", textContent: "Name" }), nameInput),
        el("label", { className: "grow" }, el("span", { className: "small muted", textContent: "Email" }), emailInput),
        el("button", { type: "submit", className: "secondary-btn", textContent: "Save", dataset: { key: "save" } })
    );
    detailsForm.addEventListener("submit", (event) => {
        event.preventDefault();
        adminUpdate(user, { display_name: nameInput.value.trim(), email: emailInput.value.trim() }, "User details saved.", rowError);
    });

    // A checkbox that saves on change. `confirmWhen(on)` returns a confirmation to ask first, if any;
    // `message(on)` is the toast shown once it's saved.
    const toggle = (label, field, disabledReason, confirmWhen, message) => {
        const input = el("input", { type: "checkbox", checked: user[field], disabled: Boolean(disabledReason), dataset: { key: field } });
        input.addEventListener("change", async () => {
            const on = input.checked;
            const question = confirmWhen(on);
            if (question && !(await confirmAction(question))) {
                input.checked = !on;
                return;
            }
            input.disabled = true;
            const updated = await adminUpdate(user, { [field]: on }, message(on), rowError);
            if (!updated) {
                input.checked = !on;
                input.disabled = false;
            }
        });
        return el("label", { className: "toggle", title: disabledReason || "" }, input, ` ${label}`);
    };

    const adminToggle = toggle("Admin", "is_admin", isMe && "You can't remove your own admin access", (on) => on && {
        title: `Make ${name} an admin?`,
        body: "Admins can see every account, change names, emails and passwords, disable or delete users, and make other people admins.",
        confirmLabel: "Make admin"
    }, (on) => (on ? `${user.email} is now an admin.` : `${user.email} is no longer an admin.`));
    const disabledToggle = toggle("Disabled", "is_disabled", isMe && "You can't disable your own account", (on) => on && {
        title: `Disable ${name}?`,
        body: "They'll be signed out everywhere and can't sign in until an admin re-enables the account. Their lists and items stay as they are.",
        confirmLabel: "Disable account",
        danger: true
    }, (on) => (on ? `${user.email} was disabled and signed out.` : `${user.email} can sign in again.`));

    const passwordInput = el("input", { type: "password", placeholder: "New password (8+ chars)", minLength: 8, autocomplete: "new-password", ariaLabel: "New password", dataset: { key: "password" } });
    const passwordForm = el("form", { className: "inline-form" },
        el("label", { className: "grow" }, passwordInput),
        el("button", { type: "submit", className: "secondary-btn", textContent: "Set password", dataset: { key: "set-password" } })
    );
    passwordForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (passwordInput.value.length < 8) {
            rowError.textContent = "Passwords must be at least 8 characters.";
            return;
        }
        const confirmed = await confirmAction({
            title: `Set a new password for ${name}?`,
            body: isMe
                ? "You'll need the new password next time you sign in."
                : "They'll be signed out everywhere and will need the new password to sign in.",
            confirmLabel: "Set password"
        });
        if (!confirmed) return;
        const saved = await adminUpdate(user, { password: passwordInput.value },
            isMe ? "Your password was changed." : `Password changed for ${user.email}. They've been signed out.`, rowError);
        if (saved) passwordInput.value = "";
    });

    const deleteButton = el("button", {
        type: "button",
        className: "danger-btn",
        textContent: "Delete user",
        disabled: isMe,
        title: isMe ? "You can't delete your own account here" : "",
        dataset: { key: "delete" }
    });
    deleteButton.addEventListener("click", () => deleteAdminUser(user, rowError, deleteButton));

    // Collapsed: one summary line. Expanded: the editing controls.
    const row = el("details", {
        className: `admin-user${user.is_disabled ? " is-disabled" : ""}`,
        open: expandedAdminUserIds.has(user.id)
    },
        el("summary", { className: "admin-user-summary" },
            el("span", { className: "admin-user-who" },
                el("strong", { textContent: `${name}${isMe ? " (you)" : ""}` }),
                el("span", { className: "small muted", textContent: user.email })
            ),
            el("span", { className: "admin-user-badges" },
                user.is_admin ? el("span", { className: "role-badge", textContent: "Admin" }) : null,
                user.is_disabled ? el("span", { className: "role-badge is-danger", textContent: "Disabled" }) : null
            ),
            el("span", { className: "small muted admin-user-lists" },
                `${plural(user.owned_list_count ?? 0, "list")} · ${user.shared_list_count ?? 0} shared · `,
                el("span", {
                    textContent: lastActiveText(user),
                    title: user.last_seen_at ? new Date(user.last_seen_at).toLocaleString() : ""
                })
            )
        ),
        el("div", { className: "admin-user-body" },
            rowError,
            el("p", { className: "small muted", textContent: `Joined ${new Date(user.created_at).toLocaleDateString()}` }),
            detailsForm,
            el("div", { className: "admin-user-actions" }, adminToggle, disabledToggle, deleteButton),
            passwordForm
        )
    );
    row.addEventListener("toggle", () => {
        if (row.open) expandedAdminUserIds.add(user.id);
        else expandedAdminUserIds.delete(user.id);
    });
    return el("li", { dataset: { userId: user.id } }, row);
}

// Shows which lists the delete would hand over or remove, then deletes on confirmation.
async function deleteAdminUser(user, rowError, button) {
    rowError.textContent = "";
    button.disabled = true;
    try {
        const preview = await api(`admin/users/${user.id}/delete-preview`);
        const listItem = (text) => el("li", { textContent: text });
        const body = [`This permanently deletes ${user.email}. It can't be undone.`];
        if (preview.handed_over.length > 0) {
            body.push("These lists are shared, so they'll move to another member:",
                el("ul", { className: "confirm-list" }, ...preview.handed_over.map((list) => listItem(`${list.name} → ${list.to_name}`))));
        }
        if (preview.deleted.length > 0) {
            body.push("Nobody else uses these lists, so they'll be deleted with their items:",
                el("ul", { className: "confirm-list" }, ...preview.deleted.map((list) => listItem(`${list.name} (${plural(list.open_items, "open item")})`))));
        }
        if (preview.handed_over.length === 0 && preview.deleted.length === 0) body.push("They don't own any lists.");

        const confirmed = await confirmAction({
            title: `Delete ${user.display_name || user.email}?`,
            body,
            confirmLabel: "Delete user",
            danger: true
        });
        if (!confirmed) return;

        await api(`admin/users/${user.id}`, { method: "DELETE" });
        expandedAdminUserIds.delete(user.id);
        showToast(`Deleted ${user.email}.`);
        await Promise.all([loadAdminUsers(), loadAdminStats()]);
    } catch (error) {
        rowError.textContent = error.message;
    } finally {
        if (button.isConnected) button.disabled = false;
    }
}

// ---------------------------------------------------------------------------
// Activity log
// ---------------------------------------------------------------------------

const ACTIVITY_SENTENCES = {
    admin_granted: (actor, target) => [actor, " made ", target, " an admin"],
    admin_revoked: (actor, target) => [actor, " removed admin access from ", target],
    user_disabled: (actor, target) => [actor, " disabled ", target],
    user_enabled: (actor, target) => [actor, " re-enabled ", target],
    password_reset: (actor, target) => [actor, " set a new password for ", target],
    details_changed: (actor, target) => [actor, " edited ", target],
    user_deleted: (actor, target) => [actor, " deleted ", target]
};

function activityDetails({ action, details }) {
    if (action === "details_changed") {
        return Object.entries(details)
            .map(([field, change]) => `${field === "email" ? "Email" : "Name"}: ${change.from || "(none)"} → ${change.to}`)
            .join(" · ");
    }
    if (action === "user_deleted") {
        const parts = [];
        if (details.lists_handed_over?.length) {
            parts.push(`Lists handed over: ${details.lists_handed_over.map((list) => `${list.name} → ${list.to}`).join(", ")}`);
        }
        if (details.lists_deleted?.length) parts.push(`Lists deleted: ${details.lists_deleted.join(", ")}`);
        return parts.join(" · ");
    }
    return "";
}

function renderActivityEntry(entry) {
    const person = (email, id, isSubject) => el("strong", {
        textContent: id && id === currentUser.id ? (isSubject ? "You" : "you") : email || "a deleted account"
    });
    const sentence = ACTIVITY_SENTENCES[entry.action] || ((actor, target) => [actor, ` ${entry.action.replaceAll("_", " ")} `, target]);
    const details = activityDetails(entry);
    return el("li", { className: "activity-entry" },
        el("p", {}, ...sentence(person(entry.actor_email, entry.actor_id, true), person(entry.target_email, entry.target_user_id, false))),
        details ? el("p", { className: "small muted activity-details", textContent: details }) : null,
        el("time", {
            className: "small muted",
            dateTime: entry.created_at,
            title: new Date(entry.created_at).toLocaleString(),
            textContent: formatElapsedTime(entry.created_at)
        })
    );
}

async function loadActivity({ reset = false } = {}) {
    const requestNumber = ++activityRequestNumber;
    const list = $("adminActivityList");
    const more = $("adminActivityMore");
    if (reset) {
        activityOffset = 0;
        list.replaceChildren(el("li", { className: "muted small", textContent: "Loading…" }));
        more.hidden = true;
    }
    more.disabled = true;
    try {
        const { entries, has_more: hasMore } = await api(`admin/activity?limit=${ACTIVITY_PAGE_SIZE}&offset=${activityOffset}`);
        if (requestNumber !== activityRequestNumber) return;
        if (reset) {
            list.replaceChildren(...(entries.length
                ? []
                : [el("li", { className: "muted small admin-empty", textContent: "No admin changes yet." })]));
        }
        list.append(...entries.map(renderActivityEntry));
        activityOffset += entries.length;
        more.hidden = !hasMore;
    } catch (error) {
        if (requestNumber === activityRequestNumber) adminError.textContent = error.message;
    } finally {
        more.disabled = false;
    }
}

$("adminActivityMore").addEventListener("click", () => loadActivity());

adminDialog.addEventListener("close", () => {
    // Pick up any changes to our own name / lists made from the admin panel.
    if (currentUser) refreshListMetadata().catch(() => {});
});

// ---------------------------------------------------------------------------
// Menus and dialogs
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Theme (dark by default; the <head> script applies a saved choice before first paint)
// ---------------------------------------------------------------------------

const THEME_KEY = "glist.theme";
const THEME_COLORS = { dark: "#121512", light: "#f3f6f2" };

function currentTheme() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(theme) {
    if (theme === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;

    const label = theme === "light" ? "Switch to dark theme" : "Switch to light theme";
    const toggle = $("themeToggle");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    $("themeMenuButton").textContent = label;
    document.querySelector('meta[name="theme-color"]').content = THEME_COLORS[theme];
}

function toggleTheme() {
    const next = currentTheme() === "light" ? "dark" : "light";
    applyTheme(next);
    try {
        localStorage.setItem(THEME_KEY, next);
    } catch {
        // Private browsing can block storage; the theme still applies for this visit.
    }
}

applyTheme(currentTheme());
$("themeToggle").addEventListener("click", toggleTheme);

// Keep other open Glist tabs in step.
window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY) applyTheme(event.newValue === "light" ? "light" : "dark");
});

const menuActions = {
    account: openAccountDialog,
    admin: openAdminDialog,
    theme: toggleTheme,
    about: () => $("aboutDialog").showModal(),
    logout: signOut
};

document.querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", () => {
        profileMenu.open = false;
        menuActions[button.dataset.action]();
    });
});

document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => button.closest("dialog").close());
});

document.addEventListener("click", (event) => {
    if (!profileMenu.contains(event.target)) profileMenu.open = false;
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function initialize() {
    try {
        const { user } = await api("auth/me");
        if (user) await setSignedIn(user);
        else handleSignedOut();
    } catch (error) {
        handleSignedOut(error.message);
    }
}

initialize();
