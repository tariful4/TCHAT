import { ref, push, onValue, off } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { doc, setDoc, getDoc, getDocs, collection, query, orderBy, limit, startAfter, onSnapshot, deleteDoc, updateDoc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

import { dbAuth, dbApp, dbChat } from "./database.js";

// ========================================================
// VERSION CONTROL SYSTEM
// ========================================================
const APP_VERSION = "2.1.1";
const savedVersion = localStorage.getItem('app_version');

if (savedVersion !== APP_VERSION) {
    localStorage.setItem('app_version', APP_VERSION);
    if ('caches' in window) {
        caches.keys().then((names) => {
            for (let name of names) caches.delete(name);
        });
    }
    setTimeout(() => {
        const baseUrl = window.location.href.split('?')[0];
        const currentSearch = window.location.search;
        const sep = currentSearch ? '&' : '?';
        window.location.replace(baseUrl + currentSearch + sep + 'v=' + APP_VERSION);
    }, 200);
}

let currentUser = JSON.parse(localStorage.getItem('user')) || null;
let currentChatId = null;
let currentChatRef = null;
let activeChatPartner = null;
let currentProfileUid = null;
let currentProfileListener = null;
let currentVisitorsListener = null;
let currentVideosListener = null;
let currentFeedListener = null;

let selectedPostFile = null;
let selectedPostMediaRaw = null;
let selectedPostMediaType = null;

let lastVisiblePost = null;
let isFetchingPosts = false;
const POSTS_LIMIT = 15;

let allPostsCache = [];
let feedSortMode = 'latest'; // 'latest' | 'foryou'
let allVideosCache = [];
let videoSortMode = 'latest'; // 'latest' | 'foryou'
const watchTimers = new Map();
const localVideoUrlCache = new Map();

const defaultPic = "https://cdn-icons-png.flaticon.com/512/149/149071.png";
let globalChatListeners = {};

function toggleLoader(show) {
    const loader = document.getElementById('loader-overlay');
    if (loader) {
        loader.classList.toggle('hidden', !show);
    }
}

// ========================================================
// LOCAL INDEXEDDB FOR LARGE VIDEO PLAYBACK (SMOOTH & NO HANG)
// ========================================================
function openLocalMediaDB() {
    return new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) return resolve(null);
        const req = indexedDB.open('tchat_media_db', 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('videos')) {
                db.createObjectStore('videos', { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function saveLocalVideoBlob(postId, file) {
    try {
        const db = await openLocalMediaDB();
        if (!db) return;
        const tx = db.transaction('videos', 'readwrite');
        tx.objectStore('videos').put({ id: postId, blob: file, savedAt: Date.now() });
    } catch { /* ignore */ }
}

async function getLocalVideoUrl(postId) {
    if (localVideoUrlCache.has(postId)) return localVideoUrlCache.get(postId);
    try {
        const db = await openLocalMediaDB();
        if (!db) return null;
        const blob = await new Promise((resolve) => {
            const tx = db.transaction('videos', 'readonly');
            const req = tx.objectStore('videos').get(postId);
            req.onsuccess = () => resolve(req.result ? req.result.blob : null);
            req.onerror = () => resolve(null);
        });
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        localVideoUrlCache.set(postId, url);
        return url;
    } catch {
        return null;
    }
}

function hydrateLocalVideos(rootEl = document) {
    rootEl.querySelectorAll('video[data-local-pid]').forEach(async (videoEl) => {
        const pid = videoEl.getAttribute('data-local-pid');
        if (videoEl.getAttribute('src')) return;
        const url = await getLocalVideoUrl(pid);
        if (url) {
            videoEl.src = url;
            const note = videoEl.closest('.post-media-container')?.querySelector('.local-video-note');
            if (note) note.remove();
        }
    });
}

// ========================================================
// LINKS: POST & PROFILE + SAFE INBOX LINKIFIER
// ========================================================
function getBaseAppUrl() {
    const origin = window.location.origin;
    const path = window.location.pathname;
    return path.includes('/TCHAT') ? `${origin}/TCHAT/` : `${origin}${path}`;
}

function getTchatPostUrl(postId) {
    return `${getBaseAppUrl()}?tchat=${encodeURIComponent(postId)}`;
}

function getProfileUrl(uid) {
    return `${getBaseAppUrl()}?profile=${encodeURIComponent(uid)}`;
}

function getSharedPostIdFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const tchatParam = params.get('tchat');
    if (tchatParam) return tchatParam;

    const match = window.location.pathname.match(/tchat[/_-]([a-zA-Z0-9_]+)/i);
    return match ? match[0] : null;
}

function getProfileIdFromUrl() {
    const params = new URLSearchParams(window.location.search);
    return params.get('profile') || params.get('u') || null;
}

async function copyTextToClipboard(text, label = "Link") {
    try {
        await navigator.clipboard.writeText(text);
        alert(`${label} copied:\n${text}`);
    } catch {
        prompt(`Copy this ${label}:`, text);
    }
}

async function copyPostLink(postId) {
    await copyTextToClipboard(getTchatPostUrl(postId), "Post link");
}

function escapeHtml(str = "") {
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function linkifyMessageText(text = "") {
    const urlRegex = /(https?:\/\/[^\s<]+|www\.[^\s<]+)/gi;
    let lastIndex = 0;
    let out = "";
    let match;

    while ((match = urlRegex.exec(text)) !== null) {
        const raw = match[0];
        out += escapeHtml(text.slice(lastIndex, match.index));
        const href = raw.toLowerCase().startsWith("www.") ? `https://${raw}` : raw;
        try {
            const parsed = new URL(href);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                const safeHref = escapeHtml(parsed.toString());
                out += `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" class="chat-link">${escapeHtml(raw)}</a>`;
            } else {
                out += escapeHtml(raw);
            }
        } catch {
            out += escapeHtml(raw);
        }
        lastIndex = match.index + raw.length;
    }
    out += escapeHtml(text.slice(lastIndex));
    return out;
}

function extractVideoTags(text = "") {
    return (text.toLowerCase().match(/#[\w\u0980-\u09FF]+/g) || []).map(t => t.slice(1));
}

function getWatchProfile() {
    return JSON.parse(localStorage.getItem('tchat_watch_profile') || '{"tags":{},"creators":{}}');
}

function recordVideoWatch(post, secondsWatched) {
    if (!post || secondsWatched < 1) return;
    const profile = getWatchProfile();
    profile.creators[post.uid] = (profile.creators[post.uid] || 0) + secondsWatched;
    const tags = post.tags && post.tags.length ? post.tags : extractVideoTags(post.text || "");
    tags.forEach(tag => {
        profile.tags[tag] = (profile.tags[tag] || 0) + secondsWatched;
    });
    localStorage.setItem('tchat_watch_profile', JSON.stringify(profile));
    if (videoSortMode === 'foryou') renderVideosFeed();
    if (feedSortMode === 'foryou') renderFeedList();
}

function scorePostForUser(post) {
    const profile = getWatchProfile();
    let score = 0;
    score += (profile.creators[post.uid] || 0) * 2.5;
    const tags = post.tags && post.tags.length ? post.tags : extractVideoTags(post.text || "");
    tags.forEach(tag => {
        score += (profile.tags[tag] || 0) * 3.5;
    });
    if (currentUser && post.likes && post.likes[currentUser.id]) score += 1.5;
    return score;
}

// ========================================================
// POST HTML GENERATOR (SUPPORTS GUEST & LOGGED-IN)
// ========================================================
function generatePostHTML(p, options = {}) {
    const isGuest = !!options.isGuest;
    const viewerId = currentUser ? currentUser.id : 'guest';
    const likeCount = (p.likes && typeof p.likes === 'object') ? Object.keys(p.likes).length : 0;
    const cmtCount = (p.comments && typeof p.comments === 'object') ? Object.keys(p.comments).length : 0;
    const isLiked = !!(p.likes && p.likes[viewerId]);

    let cmtHtml = "";
    if (p.comments) {
        Object.keys(p.comments).forEach(cid => {
            const c = p.comments[cid];
            const canDel = !isGuest && currentUser && c.uid === currentUser.id;
            cmtHtml += `<div class="comment-item"><span class="comment-user" data-uid="${c.uid}">${escapeHtml(c.name)}:</span> ${escapeHtml(c.text)}${canDel ? `<div class="cmt-actions"><i class="fas fa-trash" data-pid="${p.id}" data-cid="${cid}"></i></div>` : ''}</div>`;
        });
    }

    const mediaSrc = p.media || p.mediaUrl || "";
    let mediaMarkup = "";
    if (mediaSrc && !p.isLocalOnlyMedia) {
        if (p.mediaType === 'video') {
            mediaMarkup = `<div class="post-media-container"><video class="tchat-video" data-pid="${p.id}" src="${mediaSrc}" controls playsinline preload="metadata"></video></div>`;
        } else {
            mediaMarkup = `<div class="post-media-container"><img src="${mediaSrc}" loading="lazy"></div>`;
        }
    } else if (p.mediaType === 'video') {
        mediaMarkup = `<div class="post-media-container"><video class="tchat-video" data-pid="${p.id}" data-local-pid="${p.id}" controls playsinline preload="metadata"></video><p class="local-video-note" style="opacity:0.75;font-size:12px;padding:8px;">Video: ${escapeHtml(p.fileName || 'video')} (Saved on this device; add Storage for cross-device sync)</p></div>`;
    } else if (p.fileName) {
        mediaMarkup = `<div class="post-media-container"><p style="opacity:0.75;font-size:13px;">Attachment: ${escapeHtml(p.fileName)}</p></div>`;
    }

    const canDeletePost = !isGuest && currentUser && p.uid === currentUser.id;
    const shareUrl = getTchatPostUrl(p.id);

    return `
        <div class="post-card" id="post-card-${p.id}">
            <div class="post-header">
                <img src="${p.pic || defaultPic}" class="post-avatar profile-click" data-uid="${p.uid}">
                <div>
                    <div class="post-user profile-click" data-uid="${p.uid}">${escapeHtml(p.name)}</div>
                    <div class="post-time">${new Date(p.timestamp).toLocaleString()}</div>
                </div>
                <button type="button" class="share-link-btn" data-pid="${p.id}" title="${shareUrl}">
                    <i class="fas fa-link"></i> Share
                </button>
                ${canDeletePost ? `<i class="fas fa-trash-alt del-btn post-delete" data-pid="${p.id}"></i>` : ''}
            </div>
            <div class="post-content">${linkifyMessageText(p.text || "")}</div>
            ${mediaMarkup}
            <div class="post-stats">
                <span><i class="fas fa-thumbs-up"></i> <span id="like-count-${p.id}">${likeCount}</span></span>
                <span><span id="cmt-count-${p.id}">${cmtCount}</span> Comments</span>
            </div>
            <div class="post-actions">
                <span id="like-btn-${p.id}" class="like-toggle-action ${isLiked ? 'liked' : ''}" data-pid="${p.id}"><i class="fas fa-thumbs-up"></i> Like</span>
                <span class="comment-toggle-action" data-pid="${p.id}"><i class="fas fa-comment"></i> Comment</span>
            </div>
            <div class="comment-section" id="comments-${p.id}">
                <div id="comment-list-${p.id}">${cmtHtml}</div>
                ${!isGuest ? `
                <div class="comment-input-row">
                    <input type="text" id="cmt-inp-${p.id}" placeholder="Write a comment...">
                    <i class="fas fa-paper-plane comment-submit" data-pid="${p.id}" style="color:#8c442c; margin-top:5px; cursor:pointer;"></i>
                </div>` : `<p class="guest-note">Login to comment on TCHAT.</p>`}
            </div>
        </div>`;
}

// ========================================================
// GUEST VIEWER (NO ACCOUNT REQUIRED)
// ========================================================
async function openGuestSharedPost(postId) {
    toggleLoader(true);
    document.getElementById('auth-container').style.display = 'none';
    document.getElementById('app-interface').style.display = 'none';
    const viewer = document.getElementById('guest-post-viewer');
    const container = document.getElementById('guest-post-container');
    viewer.classList.remove('hidden');

    try {
        const snap = await getDoc(doc(dbApp, "posts", postId));
        if (!snap.exists()) {
            container.innerHTML = `<div class="post-card"><p>Post not found or removed.</p></div>`;
        } else {
            const p = snap.data();
            p.id = snap.id;
            container.innerHTML = generatePostHTML(p, { isGuest: true });
            hydrateLocalVideos(container);
            const sec = document.getElementById(`comments-${p.id}`);
            if (sec) sec.style.display = 'block';
        }
    } catch (e) {
        container.innerHTML = `<div class="post-card"><p>Error loading post: ${escapeHtml(e.message)}</p></div>`;
    }
    toggleLoader(false);
}

// Compress Image Logic
function compressImage(base64Str, maxWidth = 800, maxHeight = 800) {
    return new Promise((resolve) => {
        const img = new Image();
        img.src = base64Str;
        img.onload = () => {
            const canvas = document.createElement('canvas');
            let width = img.width;
            let height = img.height;
            if (width > height) {
                if (width > maxWidth) { height *= maxWidth / width; width = maxWidth; }
            } else {
                if (height > maxHeight) { width *= maxHeight / height; height = maxHeight; }
            }
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', 0.72));
        };
    });
}

// Auth Actions
const toggleAuth = (showReg) => {
    document.getElementById('login-form').style.display = showReg ? 'none' : 'block';
    document.getElementById('reg-form').style.display = showReg ? 'block' : 'none';
};

const login = async () => {
    const ep = document.getElementById('loginEmailPhone').value.trim();
    const ps = document.getElementById('loginPass').value.trim();
    if (!ep || !ps) return;
    toggleLoader(true);
    try {
        const querySnapshot = await getDocs(collection(dbAuth, "users"));
        let found = null;
        querySnapshot.forEach((d) => {
            if (d.data().emailPhone === ep && d.data().password === ps) found = d.data();
        });
        if (found) {
            localStorage.setItem('user', JSON.stringify(found));
            window.location.replace(window.location.href.split('?')[0]);
        } else {
            toggleLoader(false);
            alert("Invalid login!");
        }
    } catch (e) {
        toggleLoader(false);
        alert("Error logging in: " + e.message);
    }
};

const register = async () => {
    const ep = document.getElementById('regEmailPhone').value.trim();
    const ps = document.getElementById('regPass').value.trim();
    if (!ep || !ps) { alert("Please enter both Email/Phone and Password!"); return; }
    toggleLoader(true);
    try {
        const querySnapshot = await getDocs(collection(dbAuth, "users"));
        let alreadyExists = false;
        querySnapshot.forEach((d) => {
            if (d.data().emailPhone === ep) alreadyExists = true;
        });
        if (alreadyExists) { toggleLoader(false); alert("This Email or Phone is already registered!"); return; }

        const id = 'user_' + Date.now();
        const user = { id, emailPhone: ep, username: ep.split('@')[0], password: ps, profilePic: defaultPic };
        await setDoc(doc(dbAuth, "users", id), user);
        localStorage.setItem('user', JSON.stringify(user));
        toggleLoader(false);
        window.location.replace(window.location.href.split('?')[0]);
    } catch (e) {
        toggleLoader(false);
        alert("Error registering: " + e.message);
    }
};

const logout = () => {
    localStorage.removeItem('user');
    location.reload();
};

// Media Selector
const handlePostMediaSelect = (event) => {
    const file = event.target.files[0];
    if (!file) return;
    selectedPostFile = file;
    selectedPostMediaType = file.type.startsWith('video/') ? 'video' : 'image';

    const container = document.getElementById('mediaPreviewContainer');
    const oldMedia = container.querySelector('img, video');
    if (oldMedia) oldMedia.remove();

    const objectUrl = URL.createObjectURL(file);
    const mediaEl = document.createElement(selectedPostMediaType === 'image' ? 'img' : 'video');
    mediaEl.src = objectUrl;
    if (selectedPostMediaType === 'video') mediaEl.controls = true;
    container.appendChild(mediaEl);
    container.style.display = 'block';

    const statusEl = document.getElementById('uploadStatusText');
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    statusEl.innerText = `Selected ${selectedPostMediaType}: ${file.name} (${sizeMB} MB)`;
    statusEl.classList.remove('hidden');

    if (selectedPostMediaType === 'image' && file.size < 8 * 1024 * 1024) {
        const reader = new FileReader();
        reader.onload = async (e) => {
            selectedPostMediaRaw = await compressImage(e.target.result);
        };
        reader.readAsDataURL(file);
    } else {
        selectedPostMediaRaw = null;
    }
};

const clearSelectedMedia = () => {
    selectedPostFile = null;
    selectedPostMediaRaw = null;
    selectedPostMediaType = null;
    document.getElementById('postMediaInput').value = "";
    const container = document.getElementById('mediaPreviewContainer');
    container.style.display = 'none';
    const oldMedia = container.querySelector('img, video');
    if (oldMedia) oldMedia.remove();
    const statusEl = document.getElementById('uploadStatusText');
    statusEl.innerText = "";
    statusEl.classList.add('hidden');
};

// Profile Sync Dashboard
const visitProfile = async (uid) => {
    if (!currentUser) return;
    currentProfileUid = uid;
    toggleLoader(true);
    if (currentProfileListener) { currentProfileListener(); currentProfileListener = null; }
    if (currentVisitorsListener) { currentVisitorsListener(); currentVisitorsListener = null; }

    const snap = await getDoc(doc(dbAuth, "users", uid));
    if (!snap.exists()) { toggleLoader(false); return; }
    const userData = snap.data();

    document.getElementById('newsfeed-page').classList.add('hidden');
    document.getElementById('videos-page').classList.add('hidden');
    document.getElementById('load-more-container').classList.add('hidden');
    document.getElementById('users-page').classList.add('hidden');
    document.getElementById('inbox-page').classList.add('hidden');
    document.getElementById('profile-page').classList.remove('hidden');

    document.getElementById('profPic').src = userData.profilePic || defaultPic;
    document.getElementById('profName').innerText = userData.username;
    const linkEl = document.getElementById('profLinkPreview');
    if (linkEl) linkEl.innerText = getProfileUrl(uid);

    const isMe = uid === currentUser.id;
    document.getElementById('cam-label').style.display = isMe ? 'flex' : 'none';
    document.getElementById('edit-name-icon').style.display = isMe ? 'block' : 'none';

    const msgBtn = document.getElementById('msg-btn-prof');
    const themeBtn = document.getElementById('theme-toggle-btn');
    const visitorsDashboard = document.getElementById('profile-visitors-dashboard');

    if (!isMe) {
        msgBtn.style.display = 'block';
        msgBtn.onclick = () => openInbox(userData);
        themeBtn.style.display = 'none';
        visitorsDashboard.classList.add('hidden');

        await setDoc(doc(dbApp, `profile_visitors/${uid}/recent`, currentUser.id), {
            uid: currentUser.id, name: currentUser.username, pic: currentUser.profilePic || defaultPic, timestamp: Date.now()
        });
    } else {
        msgBtn.style.display = 'none';
        themeBtn.style.display = 'inline-flex';
        updateThemeButton(localStorage.getItem('theme') || 'dark');
        visitorsDashboard.classList.remove('hidden');

        const visitorsQuery = query(collection(dbApp, `profile_visitors/${currentUser.id}/recent`), orderBy("timestamp", "desc"));
        currentVisitorsListener = onSnapshot(visitorsQuery, (vSnap) => {
            const listContainer = document.getElementById('visitors-list-container');
            listContainer.innerHTML = "";
            let count = 0;
            vSnap.forEach(child => {
                const v = child.data();
                count++;
                listContainer.innerHTML += `
                    <div class="visitor-item">
                        <img src="${v.pic || defaultPic}" class="visitor-img">
                        <div class="visitor-info">
                            <span class="visitor-name" data-uid="${v.uid}">${escapeHtml(v.name)}</span>
                            <div class="visitor-time">Visited: ${new Date(v.timestamp).toLocaleString()}</div>
                        </div>
                    </div>`;
            });
            if (count === 0) listContainer.innerHTML = `<p style="font-size:12px; opacity:0.5; padding:10px;">No recent visitors yet.</p>`;
        });
    }

    const userPostsQuery = query(collection(dbApp, "posts"), orderBy("timestamp", "desc"));
    currentProfileListener = onSnapshot(userPostsQuery, (snap) => {
        const userFeed = document.getElementById('user-posts-container');
        const rows = [];
        snap.forEach(c => {
            const p = c.data();
            p.id = c.id;
            if (p.uid === uid) rows.push(generatePostHTML(p));
        });
        userFeed.innerHTML = rows.join("");
        hydrateLocalVideos(userFeed);
        toggleLoader(false);
    });

    window.history.pushState({ page: 'profile' }, 'Profile');
};

const setActiveHeaderTab = (tab) => {
    document.getElementById('feedHomeLink').classList.toggle('active-tab', tab === 'feed');
    document.getElementById('videosTabLink').classList.toggle('active-tab', tab === 'videos');
};

const showNewsfeed = () => {
    if (currentProfileListener) { currentProfileListener(); currentProfileListener = null; }
    if (currentVisitorsListener) { currentVisitorsListener(); currentVisitorsListener = null; }
    setActiveHeaderTab('feed');
    document.getElementById('profile-page').classList.add('hidden');
    document.getElementById('videos-page').classList.add('hidden');
    document.getElementById('newsfeed-page').classList.remove('hidden');
    if (lastVisiblePost) {
        document.getElementById('load-more-container').classList.remove('hidden');
    }
};

const showVideosPage = () => {
    if (currentProfileListener) { currentProfileListener(); currentProfileListener = null; }
    if (currentVisitorsListener) { currentVisitorsListener(); currentVisitorsListener = null; }
    setActiveHeaderTab('videos');
    document.getElementById('profile-page').classList.add('hidden');
    document.getElementById('newsfeed-page').classList.add('hidden');
    document.getElementById('load-more-container').classList.add('hidden');
    document.getElementById('videos-page').classList.remove('hidden');
    startVideosFeedListener();
    window.history.pushState({ page: 'videos' }, 'Videos');
};

// ========================================================
// CREATE POST (SUPPORTS VIDEO ANY SIZE WITH LOCAL CACHE)
// ========================================================
const createPost = async () => {
    if (!currentUser) return;
    const txt = document.getElementById('postText').value.trim();
    if (!txt && !selectedPostFile && !selectedPostMediaRaw) return;

    toggleLoader(true);
    const statusEl = document.getElementById('uploadStatusText');
    const pId = 'post_' + Date.now();
    const tags = extractVideoTags(txt);

    const postObj = {
        id: pId,
        uid: currentUser.id,
        name: currentUser.username,
        pic: currentUser.profilePic || defaultPic,
        text: txt,
        tags,
        shareLink: getTchatPostUrl(pId),
        timestamp: Date.now(),
        likes: {},
        comments: {}
    };

    try {
        if (selectedPostFile) {
            statusEl.classList.remove('hidden');
            statusEl.innerText = `Uploading ${selectedPostFile.name}...`;

            if (selectedPostMediaType === 'image' && selectedPostMediaRaw) {
                postObj.media = selectedPostMediaRaw;
                postObj.mediaType = 'image';
            } else if (selectedPostFile.size <= 680 * 1024) {
                const base64 = await new Promise((resolve, reject) => {
                    const r = new FileReader();
                    r.onload = () => resolve(r.result);
                    r.onerror = () => reject(r.error);
                    r.readAsDataURL(selectedPostFile);
                });
                postObj.media = base64;
                postObj.mediaType = selectedPostMediaType;
            } else {
                if (selectedPostMediaType === 'video') {
                    await saveLocalVideoBlob(pId, selectedPostFile);
                }
                postObj.mediaType = selectedPostMediaType;
                postObj.fileName = selectedPostFile.name;
                postObj.fileSizeBytes = selectedPostFile.size;
                postObj.isLocalOnlyMedia = true;
            }
        }

        await setDoc(doc(dbApp, "posts", pId), postObj);
        document.getElementById('postText').value = "";
        clearSelectedMedia();
        toggleLoader(false);
    } catch (err) {
        toggleLoader(false);
        alert("Post upload failed: " + err.message);
    }
};

// ========================================================
// FEED & VIDEOS RANKING (NEWEST FIRST + PERSONALIZED)
// ========================================================
function renderFeedList() {
    const feedContainer = document.getElementById('feed-container');
    if (!feedContainer) return;

    const sorted = [...allPostsCache].sort((a, b) => {
        if (feedSortMode === 'foryou') {
            const diff = scorePostForUser(b) - scorePostForUser(a);
            if (diff !== 0) return diff;
        }
        return b.timestamp - a.timestamp;
    });

    const frag = document.createDocumentFragment();
    sorted.forEach(p => {
        const temp = document.createElement('div');
        temp.innerHTML = generatePostHTML(p);
        frag.appendChild(temp.firstElementChild);
    });
    feedContainer.innerHTML = "";
    feedContainer.appendChild(frag);
    hydrateLocalVideos(feedContainer);
}

function renderVideosFeed() {
    const container = document.getElementById('videos-container');
    if (!container) return;

    const list = [...allVideosCache].sort((a, b) => {
        if (videoSortMode === 'foryou') {
            const diff = scorePostForUser(b) - scorePostForUser(a);
            if (diff !== 0) return diff;
        }
        return b.timestamp - a.timestamp;
    });

    if (list.length === 0) {
        container.innerHTML = `<div class="post-card"><p style="opacity:0.7;">No videos posted yet.</p></div>`;
        return;
    }

    container.innerHTML = list.map(v => generatePostHTML(v)).join("");
    hydrateLocalVideos(container);
}

function startVideosFeedListener() {
    if (currentVideosListener) return;
    const qRef = query(collection(dbApp, "posts"), orderBy("timestamp", "desc"));
    currentVideosListener = onSnapshot(qRef, (snap) => {
        const vids = [];
        snap.forEach(d => {
            const p = d.data();
            p.id = d.id;
            if (p.mediaType === 'video' && (p.media || p.mediaUrl || p.isLocalOnlyMedia)) {
                vids.push(p);
            }
        });
        allVideosCache = vids;
        renderVideosFeed();
    });
}

// Track video watch time for recommendation
document.addEventListener('play', (e) => {
    if (e.target && e.target.classList.contains('tchat-video')) {
        const pid = e.target.getAttribute('data-pid');
        watchTimers.set(pid, Date.now());
    }
}, true);

function flushVideoWatch(videoEl) {
    if (!videoEl || !videoEl.classList.contains('tchat-video')) return;
    const pid = videoEl.getAttribute('data-pid');
    const start = watchTimers.get(pid);
    if (!start) return;
    watchTimers.delete(pid);
    const seconds = (Date.now() - start) / 1000;
    const post = allVideosCache.find(v => v.id === pid) || allPostsCache.find(p => p.id === pid);
    recordVideoWatch(post, seconds);
}

document.addEventListener('pause', (e) => flushVideoWatch(e.target), true);
document.addEventListener('ended', (e) => flushVideoWatch(e.target), true);

// Optimistic Like + Boost Related Score
const toggleLike = async (pid) => {
    if (!currentUser) { alert("Please login to like posts."); return; }
    const likeBtn = document.getElementById(`like-btn-${pid}`);
    const likeCountEl = document.getElementById(`like-count-${pid}`);
    if (!likeBtn || !likeCountEl) return;

    const isAlreadyLiked = likeBtn.classList.contains('liked');
    let currentCount = parseInt(likeCountEl.innerText, 10) || 0;

    likeBtn.classList.toggle('liked', !isAlreadyLiked);
    likeCountEl.innerText = isAlreadyLiked ? currentCount - 1 : currentCount + 1;

    const post = allPostsCache.find(p => p.id === pid) || allVideosCache.find(v => v.id === pid);
    if (!isAlreadyLiked && post) recordVideoWatch(post, 4);

    try {
        const postRef = doc(dbApp, "posts", pid);
        const snap = await getDoc(postRef);
        if (snap.exists()) {
            const likes = snap.data().likes || {};
            if (likes[currentUser.id]) delete likes[currentUser.id];
            else likes[currentUser.id] = true;
            await updateDoc(postRef, { likes });
        }
    } catch {
        likeBtn.classList.toggle('liked', isAlreadyLiked);
        likeCountEl.innerText = currentCount;
    }
};

const addComment = async (pid) => {
    if (!currentUser) return;
    const inp = document.getElementById(`cmt-inp-${pid}`);
    const txt = inp.value.trim();
    if (!txt) return;
    const postRef = doc(dbApp, "posts", pid);
    const snap = await getDoc(postRef);
    if (snap.exists()) {
        const comments = snap.data().comments || {};
        const cId = 'cmt_' + Date.now();
        comments[cId] = { cid: cId, uid: currentUser.id, name: currentUser.username, text: txt, timestamp: Date.now() };
        await updateDoc(postRef, { comments });
        inp.value = "";
        const post = allPostsCache.find(p => p.id === pid) || allVideosCache.find(v => v.id === pid);
        if (post) recordVideoWatch(post, 5);
    }
};

const fetchInitialPosts = async () => {
    toggleLoader(true);
    isFetchingPosts = true;
    if (currentFeedListener) { currentFeedListener(); currentFeedListener = null; }

    const qRef = query(collection(dbApp, "posts"), orderBy("timestamp", "desc"), limit(POSTS_LIMIT));
    currentFeedListener = onSnapshot(qRef, (snapshot) => {
        const map = new Map();
        allPostsCache.forEach(p => map.set(p.id, p));

        snapshot.docChanges().forEach((change) => {
            const p = change.doc.data();
            p.id = change.doc.id;
            if (change.type === "removed") {
                map.delete(p.id);
            } else {
                map.set(p.id, p);
            }
        });

        allPostsCache = Array.from(map.values()).sort((a, b) => b.timestamp - a.timestamp);
        renderFeedList();

        if (snapshot.docs.length > 0 && !lastVisiblePost) {
            lastVisiblePost = snapshot.docs[snapshot.docs.length - 1];
            document.getElementById('load-more-container').classList.remove('hidden');
        }
        toggleLoader(false);
        isFetchingPosts = false;
    });
};

const loadMorePosts = async () => {
    if (!lastVisiblePost || isFetchingPosts) return;
    toggleLoader(true);
    isFetchingPosts = true;
    const nextQuery = query(collection(dbApp, "posts"), orderBy("timestamp", "desc"), startAfter(lastVisiblePost), limit(POSTS_LIMIT));
    const snapshot = await getDocs(nextQuery);

    if (snapshot.docs.length > 0) {
        const existingIds = new Set(allPostsCache.map(p => p.id));
        snapshot.docs.forEach(docSnap => {
            const p = docSnap.data();
            p.id = docSnap.id;
            if (!existingIds.has(p.id)) allPostsCache.push(p);
        });
        renderFeedList();
        lastVisiblePost = snapshot.docs[snapshot.docs.length - 1];
        if (snapshot.docs.length < POSTS_LIMIT) document.getElementById('load-more-container').classList.add('hidden');
    } else {
        document.getElementById('load-more-container').classList.add('hidden');
    }
    toggleLoader(false);
    isFetchingPosts = false;
};

// Chat Engine Room (Clean listener + Clickable links)
const openInbox = (user) => {
    toggleLoader(true);
    activeChatPartner = user;
    document.getElementById('users-page').classList.add('hidden');
    document.getElementById('profile-page').classList.add('hidden');
    document.getElementById('inbox-page').classList.remove('hidden');
    document.getElementById('pName').innerText = user.username;
    document.getElementById('pPic').src = user.profilePic || defaultPic;

    if (currentChatRef) {
        off(currentChatRef);
        currentChatRef = null;
    }

    const ids = [currentUser.id, user.id].sort();
    currentChatId = ids[0] + '_' + ids[1];
    currentChatRef = ref(dbChat, 'chats/' + currentChatId);

    onValue(currentChatRef, (snap) => {
        const box = document.getElementById('chat-box');
        const frag = document.createDocumentFragment();
        snap.forEach(c => {
            const m = c.val();
            const isSent = m.sender === currentUser.id;
            const wrap = document.createElement('div');
            wrap.className = `message-wrapper ${isSent ? 'sent' : 'received'}`;
            wrap.innerHTML = `<div class="message-bubble ${isSent ? 'sent' : 'received'}">${linkifyMessageText(m.text || "")}</div>`;
            frag.appendChild(wrap);
        });
        box.innerHTML = "";
        box.appendChild(frag);
        box.scrollTop = box.scrollHeight;
        toggleLoader(false);
    });

    window.history.pushState({ page: 'inbox' }, 'Inbox');
};

const sendMessage = async () => {
    const input = document.getElementById('messageInput');
    const text = input.value.trim();
    if (!text || !currentChatId) return;
    await push(ref(dbChat, 'chats/' + currentChatId), { sender: currentUser.id, text, timestamp: Date.now() });
    input.value = "";
};

// User Actions
const uploadPhoto = (event) => {
    const file = event.target.files[0];
    if (!file) return;
    toggleLoader(true);
    const reader = new FileReader();
    reader.onload = async (e) => {
        const img = await compressImage(e.target.result, 400, 400);
        await updateDoc(doc(dbAuth, "users", currentUser.id), { profilePic: img });
        currentUser.profilePic = img;
        localStorage.setItem('user', JSON.stringify(currentUser));
        location.reload();
    };
    reader.readAsDataURL(file);
};

const changeName = async () => {
    const newName = prompt("Enter new name:", currentUser.username);
    if (newName && newName.trim() !== "") {
        toggleLoader(true);
        await updateDoc(doc(dbAuth, "users", currentUser.id), { username: newName.trim() });
        currentUser.username = newName.trim();
        localStorage.setItem('user', JSON.stringify(currentUser));
        location.reload();
    }
};

const toggleTheme = () => {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const targetTheme = currentTheme === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', targetTheme);
    localStorage.setItem('theme', targetTheme);
    updateThemeButton(targetTheme);
};

function updateThemeButton(theme) {
    const btn = document.getElementById('theme-toggle-btn');
    if (!btn) return;
    btn.innerHTML = theme === 'light'
        ? `<i class="fas fa-sun"></i> <span>Light Mode</span>`
        : `<i class="fas fa-moon"></i> <span>Dark Mode</span>`;
}

// Global Event Delegation
document.addEventListener('click', async (e) => {
    const shareBtn = e.target.closest('.share-link-btn');
    if (shareBtn && shareBtn.id !== 'copyProfileLinkBtn') {
        const pid = shareBtn.getAttribute('data-pid');
        if (pid) copyPostLink(pid);
        return;
    }
    if (e.target.classList.contains('profile-click') || e.target.classList.contains('visitor-name') || e.target.classList.contains('comment-user')) {
        const uid = e.target.getAttribute('data-uid');
        if (uid && currentUser) visitProfile(uid);
    }
    if (e.target.classList.contains('like-toggle-action')) {
        const pid = e.target.getAttribute('data-pid');
        if (pid) toggleLike(pid);
    }
    if (e.target.classList.contains('comment-toggle-action')) {
        const pid = e.target.getAttribute('data-pid');
        const el = document.getElementById(`comments-${pid}`);
        if (el) el.style.display = el.style.display === 'block' ? 'none' : 'block';
    }
    if (e.target.classList.contains('comment-submit')) {
        const pid = e.target.getAttribute('data-pid');
        if (pid) addComment(pid);
    }
    if (e.target.classList.contains('post-delete')) {
        const pid = e.target.getAttribute('data-pid');
        if (pid && confirm("Delete this post?")) {
            await deleteDoc(doc(dbApp, "posts", pid));
            allPostsCache = allPostsCache.filter(p => p.id !== pid);
            allVideosCache = allVideosCache.filter(v => v.id !== pid);
            const el = document.getElementById(`post-card-${pid}`);
            if (el) el.remove();
        }
    }
    if (e.target.classList.contains('fa-trash')) {
        const pid = e.target.getAttribute('data-pid');
        const cid = e.target.getAttribute('data-cid');
        if (pid && cid && currentUser && confirm("Delete comment?")) {
            const postRef = doc(dbApp, "posts", pid);
            const snap = await getDoc(postRef);
            if (snap.exists()) {
                const comments = snap.data().comments || {};
                delete comments[cid];
                await updateDoc(postRef, { comments });
            }
        }
    }
});

// Device Back Button Handler
window.addEventListener('popstate', () => {
    const inboxPage = document.getElementById('inbox-page');
    const usersPage = document.getElementById('users-page');
    const profilePage = document.getElementById('profile-page');
    const videosPage = document.getElementById('videos-page');

    if (!inboxPage.classList.contains('hidden')) {
        if (currentChatRef) { off(currentChatRef); currentChatRef = null; }
        inboxPage.classList.add('hidden');
        activeChatPartner = null;
        window.history.pushState({ page: 'home' }, 'Home');
    } else if (!usersPage.classList.contains('hidden')) {
        usersPage.classList.add('hidden');
        window.history.pushState({ page: 'home' }, 'Home');
    } else if (!profilePage.classList.contains('hidden') || !videosPage.classList.contains('hidden')) {
        showNewsfeed();
        window.history.pushState({ page: 'home' }, 'Home');
    } else if (currentUser) {
        if (confirm("Do you want to exit TCHAT?")) {
            navigator.app ? navigator.app.exitApp() : window.close();
        } else {
            window.history.pushState({ page: 'home' }, 'Home');
        }
    }
});

// Bind Static UI Listeners
document.getElementById('toRegTxt').addEventListener('click', () => toggleAuth(true));
document.getElementById('toLoginTxt').addEventListener('click', () => toggleAuth(false));
document.getElementById('loginBtn').addEventListener('click', login);
document.getElementById('regBtn').addEventListener('click', register);
document.getElementById('logoutBtn').addEventListener('click', logout);
document.getElementById('postMediaInput').addEventListener('change', handlePostMediaSelect);
document.getElementById('clearMediaBtn').addEventListener('click', clearSelectedMedia);
document.getElementById('createPostBtn').addEventListener('click', createPost);
document.getElementById('myPic').addEventListener('click', () => currentUser && visitProfile(currentUser.id));
document.getElementById('postMyPic').addEventListener('click', () => currentUser && visitProfile(currentUser.id));
document.getElementById('feedHomeLink').addEventListener('click', showNewsfeed);
document.getElementById('videosTabLink').addEventListener('click', showVideosPage);

document.getElementById('feedSortLatestBtn').addEventListener('click', () => {
    feedSortMode = 'latest';
    document.getElementById('feedSortLatestBtn').classList.add('active');
    document.getElementById('feedSortForYouBtn').classList.remove('active');
    renderFeedList();
});
document.getElementById('feedSortForYouBtn').addEventListener('click', () => {
    feedSortMode = 'foryou';
    document.getElementById('feedSortForYouBtn').classList.add('active');
    document.getElementById('feedSortLatestBtn').classList.remove('active');
    renderFeedList();
});

document.getElementById('videoSortLatestBtn').addEventListener('click', () => {
    videoSortMode = 'latest';
    document.getElementById('videoSortLatestBtn').classList.add('active');
    document.getElementById('videoSortForYouBtn').classList.remove('active');
    renderVideosFeed();
});
document.getElementById('videoSortForYouBtn').addEventListener('click', () => {
    videoSortMode = 'foryou';
    document.getElementById('videoSortForYouBtn').classList.add('active');
    document.getElementById('videoSortLatestBtn').classList.remove('active');
    renderVideosFeed();
});

document.getElementById('copyProfileLinkBtn').addEventListener('click', () => {
    if (currentProfileUid) copyTextToClipboard(getProfileUrl(currentProfileUid), "Profile link");
});

document.getElementById('guestOpenLoginBtn').addEventListener('click', () => {
    document.getElementById('guest-post-viewer').classList.add('hidden');
    document.getElementById('auth-container').style.display = 'flex';
});
document.getElementById('profileBackBtn').addEventListener('click', () => { showNewsfeed(); window.history.back(); });
document.getElementById('theme-toggle-btn').addEventListener('click', toggleTheme);
document.getElementById('loadMoreBtn').addEventListener('click', loadMorePosts);
document.getElementById('chat-toggle-btn').addEventListener('click', () => { document.getElementById('users-page').classList.remove('hidden'); window.history.pushState({ page: 'users' }, 'Users'); });
document.getElementById('chatListCloseBtn').addEventListener('click', () => { document.getElementById('users-page').classList.add('hidden'); window.history.back(); });
document.getElementById('inboxCloseBtn').addEventListener('click', () => {
    if (currentChatRef) { off(currentChatRef); currentChatRef = null; }
    document.getElementById('inbox-page').classList.add('hidden');
    activeChatPartner = null;
    window.history.back();
});
document.getElementById('sendMessageBtn').addEventListener('click', sendMessage);
document.getElementById('messageInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendMessage();
});
document.getElementById('fileInput').addEventListener('change', uploadPhoto);
document.getElementById('edit-name-icon').addEventListener('click', changeName);
document.getElementById('pPic').addEventListener('click', () => { if (activeChatPartner) visitProfile(activeChatPartner.id); });
document.getElementById('pName').addEventListener('click', () => { if (activeChatPartner) visitProfile(activeChatPartner.id); });

// App Init Trigger
const savedTheme = localStorage.getItem('theme') || 'dark';
document.documentElement.setAttribute('data-theme', savedTheme);

const sharedPostId = getSharedPostIdFromUrl();
const sharedProfileId = getProfileIdFromUrl();

if (sharedPostId && !currentUser) {
    openGuestSharedPost(sharedPostId);
} else if (currentUser) {
    toggleLoader(true);
    document.getElementById('auth-container').style.display = 'none';
    document.getElementById('app-interface').style.display = 'flex';
    document.getElementById('myPic').src = currentUser.profilePic || defaultPic;
    document.getElementById('postMyPic').src = currentUser.profilePic || defaultPic;

    fetchInitialPosts();
    startVideosFeedListener();

    if (sharedProfileId) {
        setTimeout(() => visitProfile(sharedProfileId), 400);
    } else if (sharedPostId) {
        setTimeout(() => {
            const card = document.getElementById(`post-card-${sharedPostId}`);
            if (card) card.scrollIntoView({ behavior: 'smooth' });
        }, 1000);
    }

    window.history.pushState({ page: 'home' }, 'Home');

    onSnapshot(collection(dbAuth, "users"), (snap) => {
        const list = document.getElementById('users-list');
        const frag = document.createDocumentFragment();
        snap.forEach(c => {
            const u = c.data();
            if (u.id !== currentUser.id) {
                const div = document.createElement('div');
                div.className = 'chat-item';
                div.innerHTML = `<img src="${u.profilePic || defaultPic}"><div><h4>${escapeHtml(u.username)}</h4><small>Tap to chat</small></div>`;
                div.onclick = () => openInbox(u);
                frag.appendChild(div);
            }
        });
        list.innerHTML = "";
        list.appendChild(frag);
    });
}
