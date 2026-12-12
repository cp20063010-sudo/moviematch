/* ==========================================================================
   MovieMatch Studio — Interactive Multi-Tab Frontend Engine
   Smooth Sliding Tabs · Taste Mixer · DNA Comparator · SVG Constellation
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE = {
    theme: "moviematch_theme_v2",
    watchlist: "moviematch_watchlist_v2",
    recent: "moviematch_recent_v2",
    mixer: "moviematch_mixer_v2",
    artwork: "moviematch_art_v3",
  };

  const ART_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const ART_NEGATIVE_TTL_MS = 2 * 60 * 60 * 1000;
  const ART_MAX_ENTRIES = 500;
  const ART_MAX_CONCURRENT = 3;

  const MIXER_PRESETS = {
    pixar: [
      { movie_id: 1, title: "Toy Story (1995)", weight: 1.5 },
      { movie_id: 4886, title: "Monsters, Inc. (2001)", weight: 1.5 },
      { movie_id: 6377, title: "Finding Nemo (2003)", weight: 1.5 },
    ],
    scifi: [
      { movie_id: 2571, title: "Matrix, The (1999)", weight: 2.0 },
      { movie_id: 79132, title: "Inception (2010)", weight: 1.5 },
      { movie_id: 109487, title: "Interstellar (2014)", weight: 1.5 },
    ],
    thriller: [
      { movie_id: 47, title: "Seven (a.k.a. Se7en) (1995)", weight: 1.5 },
      { movie_id: 2959, title: "Fight Club (1999)", weight: 2.0 },
      { movie_id: 593, title: "Silence of the Lambs, The (1991)", weight: 1.5 },
    ],
    fantasy: [
      { movie_id: 4993, title: "Lord of the Rings: The Fellowship of the Ring, The (2001)", weight: 2.0 },
      { movie_id: 260, title: "Star Wars: Episode IV - A New Hope (1977)", weight: 1.5 },
      { movie_id: 4896, title: "Harry Potter and the Sorcerer's Stone (2001)", weight: 1.0 },
    ],
  };

  const state = {
    page: document.body.dataset.page || "home",
    theme: "dark",
    activeTab: "discover",

    // Discover filters
    discover: {
      q: "",
      genre: "",
      decade: "",
      sort: "popular",
      offset: 0,
      limit: 24,
      total: 0,
      items: [],
    },

    // Persistent personal lists
    watchlist: [],
    recent: [],
    mixerSeeds: [],

    // Compare selections
    compareA: null,
    compareB: null,

    // Cached stats & charts
    statsData: null,
    genreChart: null,
    decadeChart: null,

    // Movie metadata lookup (for quick buttons on server-rendered cards)
    movieIndex: new Map(),
    toastTimer: null,

    // Netflix Artwork, Backdrop Billboard & Lazy-Load Engine
    artworkCache: {},
    artworkInFlight: new Map(),
    artworkQueue: [],
    artworkActiveCount: 0,
    artworkSaveTimer: null,
    artworkObserver: null,
    heroBackdropTimer: null,
    heroBackdropTargetId: null,
    currentHeroBackdropUrl: "",
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function primaryGenre(movie) {
    if (Array.isArray(movie.genre_list) && movie.genre_list.length) return movie.genre_list[0];
    const raw = String(movie.genres || "");
    const first = raw.split("|")[0]?.trim();
    return first && first !== "(no genres listed)" ? first : "Drama";
  }

  function parseYear(title) {
    const m = String(title || "").match(/\((\d{4})\)\s*$/);
    return m ? Number(m[1]) : null;
  }

  function showToast(msg) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add("hidden"), 2900);
  }

  function readJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      // Ignore quota issues
    }
  }

  async function fetchJson(url, options = {}) {
    const res = await fetch(url, {
      headers: { Accept: "application/json", ...(options.headers || {}) },
      ...options,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.detail) detail = body.detail;
      } catch (_) {
        // Ignore parse error
      }
      throw new Error(detail);
    }
    return res.json();
  }

  function getCssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  /* ------------------------------------------------------------------------
     Netflix-Style Artwork Engine, Billboard Backdrops & Media Modal
     ------------------------------------------------------------------------ */

  function loadArtworkCache() {
    const raw = readJsonStorage(STORAGE.artwork, {});
    if (!raw || typeof raw !== "object") {
      state.artworkCache = {};
      return;
    }
    const now = Date.now();
    const cleaned = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (entry && typeof entry === "object" && Number(entry.exp || 0) > now && entry.data) {
        cleaned[key] = entry;
      }
    }
    state.artworkCache = cleaned;
  }

  function scheduleSaveArtworkCache() {
    clearTimeout(state.artworkSaveTimer);
    state.artworkSaveTimer = setTimeout(() => {
      const entries = Object.entries(state.artworkCache);
      if (entries.length > ART_MAX_ENTRIES) {
        entries.sort((a, b) => Number(a[1].exp || 0) - Number(b[1].exp || 0));
        const pruned = entries.slice(entries.length - ART_MAX_ENTRIES);
        state.artworkCache = Object.fromEntries(pruned);
      }
      writeJsonStorage(STORAGE.artwork, state.artworkCache);
    }, 650);
  }

  function getCachedArtwork(movieId) {
    const entry = state.artworkCache[String(movieId)];
    if (!entry) return null;
    if (Date.now() >= Number(entry.exp || 0)) {
      delete state.artworkCache[String(movieId)];
      return null;
    }
    return entry.data || null;
  }

  function storeCachedArtwork(movieId, data) {
    if (!data || typeof data !== "object") return;
    const hasArt = Boolean(data.poster_url || data.backdrop_url);
    const ttl = hasArt ? ART_POSITIVE_TTL_MS : ART_NEGATIVE_TTL_MS;
    state.artworkCache[String(movieId)] = {
      exp: Date.now() + ttl,
      data,
    };
    scheduleSaveArtworkCache();
  }

  function pumpArtworkQueue() {
    while (state.artworkActiveCount < ART_MAX_CONCURRENT && state.artworkQueue.length > 0) {
      const job = state.artworkQueue.shift();
      if (!job) break;
      state.artworkActiveCount += 1;

      const qs = job.detail ? "?detail=1" : "";
      fetchJson(`/api/movies/${job.id}/artwork${qs}`)
        .then((data) => {
          storeCachedArtwork(job.id, data);
          job.resolve(data);
        })
        .catch(() => {
          job.resolve(null);
        })
        .finally(() => {
          state.artworkActiveCount = Math.max(0, state.artworkActiveCount - 1);
          state.artworkInFlight.delete(job.key);
          pumpArtworkQueue();
        });
    }
  }

  function fetchMovieArtwork(movieId, highPriority = false, detail = false) {
    const id = Number(movieId);
    if (!id) return Promise.resolve(null);

    const cached = getCachedArtwork(id);
    if (cached && (!detail || cached.has_detail)) {
      return Promise.resolve(cached);
    }

    const key = detail ? `${id}:d` : String(id);
    if (state.artworkInFlight.has(key)) {
      return state.artworkInFlight.get(key);
    }

    const promise = new Promise((resolve) => {
      const job = { id, key, detail, resolve };
      if (highPriority) {
        state.artworkQueue.unshift(job);
      } else {
        state.artworkQueue.push(job);
      }
      pumpArtworkQueue();
    });

    state.artworkInFlight.set(key, promise);
    return promise;
  }

  function applyArtworkToPosterEl(posterEl, art) {
    if (!posterEl || !art) return;
    const imgUrl = art.poster_url || art.backdrop_url;
    if (!imgUrl) return;
    const img = posterEl.querySelector("img.poster-photo");
    if (!img) return;

    if (img.dataset.loadedSrc === imgUrl) {
      if (img.complete && img.naturalWidth > 0) {
        posterEl.classList.add("has-photo");
      }
      return;
    }

    img.dataset.loadedSrc = imgUrl;
    img.onload = () => {
      posterEl.classList.add("has-photo");
    };
    img.onerror = () => {
      posterEl.classList.remove("has-photo");
    };
    img.src = imgUrl;

    if (img.complete && img.naturalWidth > 0) {
      posterEl.classList.add("has-photo");
    }
  }

  function hydratePosterElement(posterEl) {
    if (!posterEl) return;
    const id = Number(posterEl.dataset.artMovieId);
    if (!id) return;

    const cached = getCachedArtwork(id);
    if (cached) {
      applyArtworkToPosterEl(posterEl, cached);
      return;
    }

    fetchMovieArtwork(id, false).then((art) => {
      if (art) applyArtworkToPosterEl(posterEl, art);
    });
  }

  function ensureArtworkObserver() {
    if (state.artworkObserver || typeof IntersectionObserver === "undefined") {
      return state.artworkObserver;
    }
    state.artworkObserver = new IntersectionObserver(
      (entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          observer.unobserve(el);
          hydratePosterElement(el);
        }
      },
      { rootMargin: "260px 0px", threshold: 0.01 }
    );
    return state.artworkObserver;
  }

  function observeArtworkCards(root = document) {
    const scope = root || document;
    const els = scope.querySelectorAll(".poster-art[data-art-movie-id]");
    if (!els.length) return;
    const observer = ensureArtworkObserver();

    els.forEach((el) => {
      const id = Number(el.dataset.artMovieId);
      if (!id) return;

      const cached = getCachedArtwork(id);
      if (cached) {
        el.dataset.artBound = "1";
        applyArtworkToPosterEl(el, cached);
        return;
      }

      if (el.dataset.artBound === "1") return;
      el.dataset.artBound = "1";

      if (observer) {
        observer.observe(el);
      } else {
        hydratePosterElement(el);
      }
    });
  }

  function setHomeHeroBackdrop(movie, art) {
    const hero = $("homeHeroBillboard");
    const img = $("homeHeroBackdropImg");
    const caption = $("homeHeroCaption");
    const captionTitle = $("homeHeroCaptionTitle");
    if (!hero || !img || !movie || !art) return;

    const bgUrl = art.backdrop_url || art.poster_url;
    if (!bgUrl) return;

    const movieId = Number(movie.movie_id);
    state.heroBackdropTargetId = movieId;
    if (state.currentHeroBackdropUrl === bgUrl && hero.classList.contains("has-backdrop")) {
      if (caption && captionTitle) {
        caption.href = `/recommendations/${movieId}`;
        captionTitle.textContent = movie.title;
        caption.classList.remove("hidden");
      }
      return;
    }

    const preloader = new Image();
    preloader.referrerPolicy = "no-referrer";
    preloader.onload = () => {
      if (state.heroBackdropTargetId !== movieId) return;
      state.currentHeroBackdropUrl = bgUrl;
      img.src = bgUrl;
      hero.classList.add("has-backdrop");
      if (caption && captionTitle) {
        caption.href = `/recommendations/${movieId}`;
        captionTitle.textContent = movie.title;
        caption.classList.remove("hidden");
      }
    };
    preloader.src = bgUrl;
  }

  function primeHomeHeroFromFirstCard() {
    const firstCard = document.querySelector("#discoverGrid .movie-card[data-movie-id]");
    if (!firstCard) return;
    const id = Number(firstCard.dataset.movieId);
    const movie = state.movieIndex.get(id);
    if (!movie) return;

    state.heroBackdropTargetId = id;
    fetchMovieArtwork(id, true).then((art) => {
      if (art) setHomeHeroBackdrop(movie, art);
    });
  }

  function openMediaModal(title, contentHtml) {
    const modal = $("mediaModal");
    const titleEl = $("mediaModalTitle");
    const bodyEl = $("mediaModalBody");
    if (!modal || !bodyEl) return;

    if (titleEl) titleEl.textContent = title || "Xem trước";
    bodyEl.innerHTML = contentHtml;
    modal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function closeMediaModal() {
    const modal = $("mediaModal");
    const bodyEl = $("mediaModalBody");
    if (!modal || modal.classList.contains("hidden")) return;
    modal.classList.add("hidden");
    if (bodyEl) bodyEl.innerHTML = "";
    document.body.style.overflow = "";
  }

  function openTrailerModal(movieTitle, art) {
    if (!art) return;
    if (art.youtube_key) {
      const safeKey = encodeURIComponent(String(art.youtube_key));
      openMediaModal(
        `Trailer · ${movieTitle}`,
        `<iframe src="https://www.youtube.com/embed/${safeKey}?autoplay=1&rel=0" title="Trailer ${escapeHtml(movieTitle)}" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe>`
      );
      return;
    }
    if (art.preview_url) {
      openMediaModal(
        `Trailer · ${movieTitle}`,
        `<video controls autoplay playsinline preload="metadata" src="${escapeHtml(art.preview_url)}"></video>`
      );
    }
  }

  function openBackdropLightbox(movieTitle, imageUrl) {
    if (!imageUrl) return;
    openMediaModal(
      `Hình nền HD · ${movieTitle}`,
      `<img src="${escapeHtml(imageUrl)}" alt="Hình nền ${escapeHtml(movieTitle)}" referrerpolicy="no-referrer" />`
    );
  }

  /* ------------------------------------------------------------------------
     Movie Cache, Watchlist, Recent & Mixer State Helpers
     ------------------------------------------------------------------------ */

  function rememberMovie(m) {
    if (!m || !m.movie_id) return;
    const id = Number(m.movie_id);
    const normalized = {
      movie_id: id,
      title: String(m.title || ""),
      genres: String(m.genres || ""),
      genre_list: Array.isArray(m.genre_list)
        ? m.genre_list
        : String(m.genres || "")
            .split("|")
            .filter((g) => g && g !== "(no genres listed)"),
      year: m.year ?? parseYear(m.title),
      average_rating: Number(m.average_rating || 0),
      rating_count: Number(m.rating_count || 0),
    };
    state.movieIndex.set(id, normalized);
    return normalized;
  }

  function indexServerRenderedCards() {
    document.querySelectorAll(".movie-card[data-movie-id]").forEach((card) => {
      rememberMovie({
        movie_id: Number(card.dataset.movieId),
        title: card.dataset.title,
        genres: card.dataset.genres,
        average_rating: Number(card.dataset.rating),
        rating_count: Number(card.dataset.count),
      });
    });
  }

  function isInWatchlist(movieId) {
    return state.watchlist.some((m) => Number(m.movie_id) === Number(movieId));
  }

  function isInMixer(movieId) {
    return state.mixerSeeds.some((m) => Number(m.movie_id) === Number(movieId));
  }

  function updateTabBadges() {
    const mBadge = $("mixerTabBadge");
    if (mBadge) {
      mBadge.textContent = String(state.mixerSeeds.length);
      mBadge.classList.toggle("hidden", state.mixerSeeds.length === 0);
    }
    const wBadge = $("watchlistTabBadge");
    if (wBadge) {
      wBadge.textContent = String(state.watchlist.length);
      wBadge.classList.toggle("hidden", state.watchlist.length === 0);
    }
    syncQuickButtonStates();
  }

  function syncQuickButtonStates() {
    document.querySelectorAll('[data-action="toggle-watchlist"]').forEach((btn) => {
      const id = Number(btn.dataset.movieId);
      const saved = isInWatchlist(id);
      btn.classList.toggle("is-saved", saved);
      btn.innerHTML = saved ? "&#9733; Đã lưu" : "&#9734; Lưu";
    });
    document.querySelectorAll('[data-action="add-mixer"]').forEach((btn) => {
      const id = Number(btn.dataset.movieId);
      const added = isInMixer(id);
      btn.classList.toggle("is-saved", added);
      btn.textContent = added ? "✓ Trong gu" : "+ Trộn gu";
    });

    const detailW = $("detailWatchlistBtn");
    if (detailW) {
      const saved = isInWatchlist(Number(detailW.dataset.movieId));
      detailW.innerHTML = saved ? "&#9733; Đã lưu Tủ phim" : "&#9734; Lưu vào Tủ phim";
    }
    const detailM = $("detailAddMixerBtn");
    if (detailM) {
      const added = isInMixer(Number(detailM.dataset.movieId));
      detailM.textContent = added ? "✓ Đã có trong Trộn gu AI" : "+ Thêm vào Trộn gu AI";
    }
  }

  function toggleWatchlist(movie) {
    const m = rememberMovie(movie);
    if (!m) return;
    const idx = state.watchlist.findIndex((item) => Number(item.movie_id) === m.movie_id);
    if (idx >= 0) {
      state.watchlist.splice(idx, 1);
      showToast(`Đã bỏ "${m.title}" khỏi Tủ phim.`);
    } else {
      state.watchlist.unshift(m);
      showToast(`Đã lưu "${m.title}" vào Tủ phim.`);
    }
    writeJsonStorage(STORAGE.watchlist, state.watchlist);
    updateTabBadges();
    if (state.activeTab === "watchlist") renderWatchlistTab();
  }

  function recordRecentMovie(movie) {
    const m = rememberMovie(movie);
    if (!m) return;
    state.recent = state.recent.filter((item) => Number(item.movie_id) !== m.movie_id);
    state.recent.unshift(m);
    if (state.recent.length > 12) state.recent.length = 12;
    writeJsonStorage(STORAGE.recent, state.recent);
  }

  function addMovieToMixer(movie, silent = false) {
    const m = rememberMovie(movie);
    if (!m) return false;
    if (isInMixer(m.movie_id)) {
      if (!silent) showToast(`"${m.title}" đã nằm trong bộ Trộn gu.`);
      return false;
    }
    if (state.mixerSeeds.length >= 5) {
      if (!silent) showToast("Tối đa 5 phim gốc cho mỗi lần trộn gu.");
      return false;
    }
    state.mixerSeeds.push({ ...m, weight: 1.5 });
    writeJsonStorage(STORAGE.mixer, state.mixerSeeds);
    updateTabBadges();
    renderMixerSeeds();
    if (!silent) showToast(`Đã thêm "${m.title}" vào Trộn gu AI (${state.mixerSeeds.length}/5).`);
    return true;
  }

  /* ------------------------------------------------------------------------
     Theme & Animated Tab Rail
     ------------------------------------------------------------------------ */

  function applyTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    writeJsonStorage(STORAGE.theme, state.theme);

    $("iconSun")?.classList.toggle("hidden", state.theme === "light");
    $("iconMoon")?.classList.toggle("hidden", state.theme !== "light");

    if (state.statsData && state.activeTab === "stats") {
      renderStatsCharts(state.statsData);
    }
    if (state.detailGraphData && $("detailViewGraph")?.classList.contains("active")) {
      renderConstellationGraph(state.detailGraphData.movie, state.detailGraphData.recs);
    }
  }

  function positionTabSlider(activeBtn) {
    const slider = $("mainTabSlider");
    const rail = $("mainTabRail");
    if (!slider || !rail || !activeBtn) return;

    const left = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    slider.style.width = `${width}px`;
    slider.style.transform = `translateX(${left}px)`;
    slider.style.opacity = "1";
  }

  function switchTab(tabName, updateHash = true) {
    if (state.page !== "home") {
      window.location.href = `/#${encodeURIComponent(tabName)}`;
      return;
    }

    const validTabs = ["discover", "mixer", "compare", "stats", "watchlist"];
    const target = validTabs.includes(tabName) ? tabName : "discover";
    state.activeTab = target;

    let activeBtn = null;
    document.querySelectorAll("#mainTabRail .tab-btn").forEach((btn) => {
      const isMatch = btn.dataset.tab === target;
      btn.classList.toggle("active", isMatch);
      btn.setAttribute("aria-selected", String(isMatch));
      if (isMatch) activeBtn = btn;
    });

    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.dataset.tabPanel === target);
    });

    if (activeBtn) {
      requestAnimationFrame(() => positionTabSlider(activeBtn));
    }

    if (updateHash) {
      const nextHash = `#${target}`;
      if (window.location.hash !== nextHash) {
        history.replaceState(null, "", nextHash);
      }
    }

    // Lazy load tab data on first visit
    if (target === "mixer") {
      renderMixerSeeds();
    } else if (target === "stats") {
      loadStatsTab(false);
    } else if (target === "watchlist") {
      renderWatchlistTab();
    }
  }

  /* ------------------------------------------------------------------------
     Card Renderer (Reusable Across Discover, Watchlist, Compare)
     ------------------------------------------------------------------------ */

  function renderMovieCardHtml(movie, extra = {}) {
    const m = rememberMovie(movie);
    const pg = primaryGenre(m);
    const saved = isInWatchlist(m.movie_id);
    const inMix = isInMixer(m.movie_id);
    const badgeTopLeft = extra.rank
      ? `<span class="poster-rank">#${extra.rank}</span>`
      : `<span class="poster-year">${escapeHtml(m.year || "Film")}</span>`;

    let bodyExtra = "";
    if (typeof extra.scorePct === "number") {
      const label = extra.scoreLabel || "Độ hợp gu";
      bodyExtra = `
        <div class="sim-bar-wrap">
          <div class="sim-bar-head">
            <span>${escapeHtml(label)}</span>
            <strong class="mono-accent">${extra.scorePct.toFixed(1)}%</strong>
          </div>
          <div class="sim-bar-track">
            <div class="sim-bar-fill" style="width:${Math.min(100, Math.max(4, extra.scorePct))}%"></div>
          </div>
        </div>
      `;
    }

    let seedChipsHtml = "";
    if (Array.isArray(extra.matchedSeeds) && extra.matchedSeeds.length) {
      seedChipsHtml = `
        <div class="matched-seed-chips">
          ${extra.matchedSeeds
            .slice(0, 3)
            .map(
              (s) =>
                `<span class="seed-match-chip" title="Tương đồng ${s.similarity} · ${s.common_raters} người chung">${escapeHtml(
                  s.title.replace(/\s*\(\d{4}\)$/, "").slice(0, 18)
                )} (${(s.similarity * 100).toFixed(0)}%)</span>`
            )
            .join("")}
        </div>
      `;
    }

    const metaLeft =
      extra.metaLeft !== undefined
        ? escapeHtml(extra.metaLeft)
        : `${m.rating_count.toLocaleString("vi-VN")} lượt`;

    return `
      <article class="movie-card" data-movie-id="${m.movie_id}">
        <a class="poster-link" href="/recommendations/${m.movie_id}">
          <div class="poster-art" data-primary-genre="${escapeHtml(pg)}" data-art-movie-id="${m.movie_id}">
            <img class="poster-photo" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
            <div class="poster-scrim" aria-hidden="true"></div>
            ${badgeTopLeft}
            <span class="poster-rating">&#9733; ${m.average_rating.toFixed(2)}</span>
            <div class="poster-monogram" aria-hidden="true">${escapeHtml(m.title.slice(0, 2).toUpperCase())}</div>
            <span class="poster-genre-label">${escapeHtml(pg)}</span>
          </div>
          <div class="card-body">
            <h3 class="card-title">${escapeHtml(m.title)}</h3>
            <p class="card-genres">${escapeHtml(m.genres.replaceAll("|", " · "))}</p>
            ${bodyExtra}
            ${seedChipsHtml}
            <div class="card-meta">
              <span class="mono-stat">${metaLeft}</span>
              <span class="card-cta">Xem gợi ý &rarr;</span>
            </div>
          </div>
        </a>
        <div class="card-quick-actions">
          <button type="button" class="quick-btn ${inMix ? "is-saved" : ""}" data-action="add-mixer" data-movie-id="${m.movie_id}">
            ${inMix ? "✓ Trong gu" : "+ Trộn gu"}
          </button>
          <button type="button" class="quick-btn ${saved ? "is-saved" : ""}" data-action="toggle-watchlist" data-movie-id="${m.movie_id}">
            ${saved ? "&#9733; Đã lưu" : "&#9734; Lưu"}
          </button>
        </div>
      </article>
    `;
  }

  /* ------------------------------------------------------------------------
     Reusable Live Autocomplete Helper
     ------------------------------------------------------------------------ */

  function attachAutocomplete(inputEl, menuEl, onSelect) {
    if (!inputEl || !menuEl) return;
    let debounceTimer = null;
    let items = [];
    let focusIndex = -1;

    function close() {
      menuEl.classList.add("hidden");
      menuEl.innerHTML = "";
      items = [];
      focusIndex = -1;
    }

    function renderMenu() {
      if (!items.length) {
        close();
        return;
      }
      menuEl.innerHTML = items
        .map(
          (m, idx) => `
          <button type="button" class="auto-item ${idx === focusIndex ? "is-focused" : ""}" data-idx="${idx}" role="option">
            <span>
              <span class="auto-item-title">${escapeHtml(m.title)}</span>
              <span class="auto-item-genres">${escapeHtml(m.genres.replaceAll("|", " · "))}</span>
            </span>
            <span class="auto-item-rating">&#9733; ${Number(m.average_rating || 0).toFixed(2)}</span>
          </button>
        `
        )
        .join("");
      menuEl.classList.remove("hidden");
    }

    inputEl.addEventListener("input", () => {
      const q = inputEl.value.trim();
      clearTimeout(debounceTimer);
      if (q.length < 2) {
        close();
        return;
      }
      debounceTimer = setTimeout(async () => {
        try {
          const data = await fetchJson(`/api/movies?q=${encodeURIComponent(q)}&limit=8`);
          items = Array.isArray(data) ? data.map(rememberMovie) : [];
          focusIndex = -1;
          renderMenu();
        } catch (_) {
          close();
        }
      }, 210);
    });

    inputEl.addEventListener("keydown", (e) => {
      if (menuEl.classList.contains("hidden") || !items.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusIndex = (focusIndex + 1) % items.length;
        renderMenu();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        focusIndex = (focusIndex - 1 + items.length) % items.length;
        renderMenu();
      } else if (e.key === "Enter" && focusIndex >= 0) {
        e.preventDefault();
        const chosen = items[focusIndex];
        close();
        onSelect(chosen);
      } else if (e.key === "Escape") {
        close();
      }
    });

    menuEl.addEventListener("mousedown", (e) => {
      const btn = e.target.closest(".auto-item[data-idx]");
      if (!btn) return;
      e.preventDefault();
      const chosen = items[Number(btn.dataset.idx)];
      close();
      if (chosen) onSelect(chosen);
    });

    document.addEventListener("click", (e) => {
      if (!inputEl.contains(e.target) && !menuEl.contains(e.target)) {
        close();
      }
    });
  }

  /* ------------------------------------------------------------------------
     Tab 1: Discover & Smart Filtering
     ------------------------------------------------------------------------ */

  async function runDiscoverQuery(append = false) {
    const grid = $("discoverGrid");
    if (!grid) return;

    const d = state.discover;
    if (!append) d.offset = 0;

    const params = new URLSearchParams({
      q: d.q,
      genre: d.genre,
      decade: d.decade,
      sort: d.sort,
      limit: String(d.limit),
      offset: String(d.offset),
    });

    try {
      if (!append) {
        grid.style.opacity = "0.65";
      }
      const data = await fetchJson(`/api/movies/browse?${params.toString()}`);
      d.total = data.total || 0;
      const batch = (data.movies || []).map(rememberMovie);
      d.items = append ? [...d.items, ...batch] : batch;

      const heading = $("discoverHeading");
      const sub = $("discoverSubheading");
      const pill = $("discoverCountPill");

      const sortLabels = {
        popular: "Phim phổ biến nhất",
        top_rated: "Top phim điểm cao nhất (IMDb Weighted)",
        hidden_gems: "Viên ngọc ẩn (Hidden Gems)",
        newest: "Phim mới nhất",
        random: "Khám phá ngẫu nhiên",
      };

      if (heading) {
        if (d.q) heading.textContent = `Kết quả cho "${d.q}"`;
        else if (d.genre) heading.textContent = `${sortLabels[d.sort] || "Phim"} · Thể loại ${d.genre}`;
        else heading.textContent = sortLabels[d.sort] || "Khám phá phim";
      }
      if (sub) {
        const parts = [];
        if (d.genre) parts.push(`Thể loại: ${d.genre}`);
        if (d.decade) parts.push(`Thập kỷ: ${d.decade}`);
        sub.textContent = parts.length
          ? `${parts.join(" · ")} · Hiển thị ${d.items.length} / ${d.total.toLocaleString("vi-VN")} phim`
          : `Hiển thị ${d.items.length} / ${d.total.toLocaleString("vi-VN")} bộ phim phù hợp`;
      }
      if (pill) pill.textContent = `${d.total.toLocaleString("vi-VN")} phim`;

      if (!d.items.length) {
        grid.innerHTML = `
          <div class="empty-state">
            <h3>Không tìm thấy phim phù hợp</h3>
            <p>Thử đổi thể loại, bỏ lọc thập kỷ hoặc tìm một từ khóa tiếng Anh ngắn hơn.</p>
          </div>
        `;
      } else {
        grid.innerHTML = d.items.map((m) => renderMovieCardHtml(m)).join("");
        observeArtworkCards(grid);
        if (!append && d.items[0]) {
          const leadMovie = d.items[0];
          state.heroBackdropTargetId = leadMovie.movie_id;
          fetchMovieArtwork(leadMovie.movie_id, true).then((art) => {
            if (art) setHomeHeroBackdrop(leadMovie, art);
          });
        }
      }

      const loadMoreWrap = $("discoverLoadMoreWrap");
      if (loadMoreWrap) {
        loadMoreWrap.classList.toggle("hidden", d.items.length >= d.total);
      }
    } catch (err) {
      showToast(`Lỗi tải danh sách phim: ${err.message}`);
    } finally {
      grid.style.opacity = "1";
    }
  }

  function initDiscoverTab() {
    const input = $("discoverSearchInput");
    const clearBtn = $("discoverClearBtn");
    const form = $("discoverSearchForm");

    if (input) {
      state.discover.q = input.value.trim();
      clearBtn?.classList.toggle("hidden", !state.discover.q);

      input.addEventListener("input", () => {
        clearBtn?.classList.toggle("hidden", !input.value.trim());
      });

      attachAutocomplete(input, $("discoverAutocomplete"), (movie) => {
        window.location.href = `/recommendations/${movie.movie_id}`;
      });
    }

    clearBtn?.addEventListener("click", () => {
      if (input) input.value = "";
      clearBtn.classList.add("hidden");
      state.discover.q = "";
      runDiscoverQuery(false);
    });

    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      state.discover.q = (input?.value || "").trim();
      runDiscoverQuery(false);
    });

    document.querySelectorAll("[data-quick-search]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = btn.dataset.quickSearch || "";
        if (input) input.value = q;
        clearBtn?.classList.remove("hidden");
        state.discover.q = q;
        runDiscoverQuery(false);
      });
    });

    $("discoverGenreStrip")?.addEventListener("click", (e) => {
      const pill = e.target.closest(".genre-pill");
      if (!pill) return;
      document.querySelectorAll("#discoverGenreStrip .genre-pill").forEach((b) => b.classList.remove("active"));
      pill.classList.add("active");
      state.discover.genre = pill.dataset.genre || "";
      runDiscoverQuery(false);
    });

    $("discoverDecadeSelect")?.addEventListener("change", (e) => {
      state.discover.decade = e.target.value;
      runDiscoverQuery(false);
    });

    $("discoverSortSelect")?.addEventListener("change", (e) => {
      state.discover.sort = e.target.value;
      runDiscoverQuery(false);
    });

    $("discoverLoadMoreBtn")?.addEventListener("click", () => {
      state.discover.offset += state.discover.limit;
      runDiscoverQuery(true);
    });

    // Hovering any card smoothly previews its large backdrop on the Home Cinema Billboard
    $("discoverGrid")?.addEventListener("mouseover", (e) => {
      const card = e.target.closest(".movie-card[data-movie-id]");
      if (!card) return;
      const id = Number(card.dataset.movieId);
      if (!id || id === state.heroBackdropTargetId) return;
      const movie = state.movieIndex.get(id);
      if (!movie) return;

      clearTimeout(state.heroBackdropTimer);
      state.heroBackdropTimer = setTimeout(() => {
        const cached = getCachedArtwork(id);
        if (cached && (cached.backdrop_url || cached.poster_url)) {
          setHomeHeroBackdrop(movie, cached);
        } else {
          fetchMovieArtwork(id, true).then((art) => {
            if (art) setHomeHeroBackdrop(movie, art);
          });
        }
      }, 220);
    });
  }

  /* ------------------------------------------------------------------------
     Tab 2: Multi-Movie Taste Mixer
     ------------------------------------------------------------------------ */

  function renderMixerSeeds() {
    const list = $("mixerSeedList");
    const counter = $("mixerSeedCounter");
    const runBtn = $("runMixerBtn");
    if (!list) return;

    if (counter) counter.textContent = `${state.mixerSeeds.length} / 5 phim đã chọn`;
    if (runBtn) runBtn.disabled = state.mixerSeeds.length === 0;

    if (!state.mixerSeeds.length) {
      list.innerHTML = `
        <div class="empty-mini">
          Chưa có phim gốc nào. Tìm tên phim ở ô trên, bấm <strong>+ Trộn gu</strong> ở tab Khám phá, hoặc chọn một bộ gu mẫu!
        </div>
      `;
      return;
    }

    list.innerHTML = state.mixerSeeds
      .map(
        (seed) => `
        <div class="seed-item" data-seed-id="${seed.movie_id}">
          <div class="seed-item-top">
            <span class="seed-item-title">${escapeHtml(seed.title)}</span>
            <button type="button" class="seed-remove-btn" data-remove-seed="${seed.movie_id}" aria-label="Xóa phim">&times;</button>
          </div>
          <div class="seed-weight-row">
            <span>Ưu tiên</span>
            <input type="range" min="0.5" max="3" step="0.5" value="${seed.weight || 1.5}" data-weight-seed="${seed.movie_id}" />
            <span class="seed-weight-val">${Number(seed.weight || 1.5).toFixed(1)}x</span>
          </div>
        </div>
      `
      )
      .join("");
  }

  async function runMixer() {
    const grid = $("mixerResultGrid");
    const countEl = $("mixerResultCount");
    const titleEl = $("mixerResultTitle");
    if (!grid || !state.mixerSeeds.length) return;

    grid.innerHTML = `<div class="empty-state"><h3>Đang tổng hợp ma trận gợi ý đa phim...</h3></div>`;

    try {
      const payload = {
        items: state.mixerSeeds.map((s) => ({ movie_id: s.movie_id, weight: Number(s.weight || 1.5) })),
        limit: 20,
      };
      const data = await fetchJson("/api/recommendations/mix", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const recs = data.recommendations || [];
      if (countEl) countEl.textContent = `${recs.length} gợi ý`;
      if (titleEl) titleEl.textContent = `Top ${recs.length} phim phối trộn từ ${data.seeds?.length || state.mixerSeeds.length} phim gốc`;

      if (!recs.length) {
        grid.innerHTML = `
          <div class="empty-state">
            <h3>Chưa có đủ dữ liệu liên kết</h3>
            <p>Các phim bạn chọn có quá ít đánh giá chung. Hãy thử chọn phim phổ biến hơn (&ge; 10 lượt đánh giá).</p>
          </div>
        `;
        return;
      }

      grid.innerHTML = recs
        .map((item) =>
          renderMovieCardHtml(item, {
            rank: item.rank,
            scorePct: Number(item.mix_score || 0) * 100,
            scoreLabel: `Khớp ${item.matched_count}/${state.mixerSeeds.length} phim gốc`,
            metaLeft: `${item.total_common_raters} lượt chung`,
            matchedSeeds: item.matched_seeds,
          })
        )
        .join("");
      observeArtworkCards(grid);
    } catch (err) {
      grid.innerHTML = `<div class="empty-state"><h3>Lỗi trộn gu</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function initMixerTab() {
    attachAutocomplete($("mixerSearchInput"), $("mixerAutocomplete"), (movie) => {
      addMovieToMixer(movie);
      if ($("mixerSearchInput")) $("mixerSearchInput").value = "";
    });

    $("mixerSeedList")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-remove-seed]");
      if (!btn) return;
      const id = Number(btn.dataset.removeSeed);
      state.mixerSeeds = state.mixerSeeds.filter((s) => Number(s.movie_id) !== id);
      writeJsonStorage(STORAGE.mixer, state.mixerSeeds);
      updateTabBadges();
      renderMixerSeeds();
    });

    $("mixerSeedList")?.addEventListener("input", (e) => {
      const slider = e.target.closest("[data-weight-seed]");
      if (!slider) return;
      const id = Number(slider.dataset.weightSeed);
      const val = Number(slider.value);
      const target = state.mixerSeeds.find((s) => Number(s.movie_id) === id);
      if (target) {
        target.weight = val;
        writeJsonStorage(STORAGE.mixer, state.mixerSeeds);
        const label = slider.parentElement?.querySelector(".seed-weight-val");
        if (label) label.textContent = `${val.toFixed(1)}x`;
      }
    });

    $("mixerClearAllBtn")?.addEventListener("click", () => {
      state.mixerSeeds = [];
      writeJsonStorage(STORAGE.mixer, []);
      updateTabBadges();
      renderMixerSeeds();
      showToast("Đã xóa toàn bộ phim gốc trong Trộn gu AI.");
    });

    $("runMixerBtn")?.addEventListener("click", runMixer);

    document.querySelectorAll("[data-mixer-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.mixerPreset;
        const preset = MIXER_PRESETS[key];
        if (!preset) return;
        state.mixerSeeds = preset.map((p) => ({ ...p }));
        writeJsonStorage(STORAGE.mixer, state.mixerSeeds);
        updateTabBadges();
        renderMixerSeeds();
        runMixer();
      });
    });
  }

  /* ------------------------------------------------------------------------
     Tab 3: Movie DNA Comparator
     ------------------------------------------------------------------------ */

  function updateCompareSlots() {
    const slotA = $("comparePickedA");
    const slotB = $("comparePickedB");
    const btn = $("runCompareBtn");

    if (slotA) {
      slotA.textContent = state.compareA ? `✓ ${state.compareA.title}` : "Chưa chọn phim A";
      slotA.classList.toggle("has-movie", Boolean(state.compareA));
    }
    if (slotB) {
      slotB.textContent = state.compareB ? `✓ ${state.compareB.title}` : "Chưa chọn phim B";
      slotB.classList.toggle("has-movie", Boolean(state.compareB));
    }
    if (btn) {
      btn.disabled = !(state.compareA && state.compareB && state.compareA.movie_id !== state.compareB.movie_id);
    }
  }

  async function runCompare(idA, idB) {
    const area = $("compareResultArea");
    if (!area) return;

    area.innerHTML = `<div class="empty-state"><h3>Đang đối chiếu DNA điện ảnh...</h3></div>`;

    try {
      const data = await fetchJson(`/api/movies/compare?movie_a=${idA}&movie_b=${idB}`);
      state.compareA = rememberMovie(data.movie_a);
      state.compareB = rememberMovie(data.movie_b);
      if ($("compareInputA")) $("compareInputA").value = state.compareA.title;
      if ($("compareInputB")) $("compareInputB").value = state.compareB.title;
      updateCompareSlots();

      const edge = data.direct_edge || {};
      const directFound = edge.a_to_b || edge.b_to_a;
      const overlap = data.genre_overlap || { shared: [], only_a: [], only_b: [], jaccard_pct: 0 };
      const bridges = data.shared_neighbors || [];

      area.innerHTML = `
        <div class="compare-summary-grid">
          <article class="surface-card">
            <span class="stat-label">Độ tương thích tổng hợp</span>
            <div class="compare-score-ring">${Number(data.compatibility_pct || 0).toFixed(1)}%</div>
            <p class="muted-small">
              ${
                directFound
                  ? `Có liên kết trực tiếp trong Top 20 (Cosine: ${edge.max_similarity.toFixed(4)} · ${directFound.common_raters} người chung)`
                  : "Chưa nằm trong Top 20 trực tiếp của nhau — kiểm tra phim cầu nối bên dưới."
              }
            </p>
          </article>

          <article class="surface-card">
            <span class="stat-label">Giao thoa thể loại (Jaccard ${overlap.jaccard_pct}%)</span>
            <div class="genre-venn">
              ${overlap.shared.map((g) => `<span class="venn-chip venn-shared">Chung: ${escapeHtml(g)}</span>`).join("")}
              ${overlap.only_a.map((g) => `<span class="venn-chip venn-a">Chỉ A: ${escapeHtml(g)}</span>`).join("")}
              ${overlap.only_b.map((g) => `<span class="venn-chip venn-b">Chỉ B: ${escapeHtml(g)}</span>`).join("")}
            </div>
          </article>

          <article class="surface-card">
            <span class="stat-label">Đối chiếu chỉ số khán giả</span>
            <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;font-size:0.84rem;">
              <div><strong>A:</strong> ${escapeHtml(state.compareA.title)} — <span class="mono-accent">&#9733; ${state.compareA.average_rating.toFixed(2)}</span> (${state.compareA.rating_count} lượt)</div>
              <div><strong>B:</strong> ${escapeHtml(state.compareB.title)} — <span class="mono-accent">&#9733; ${state.compareB.average_rating.toFixed(2)}</span> (${state.compareB.rating_count} lượt)</div>
            </div>
          </article>
        </div>

        <div class="section-head">
          <div>
            <h2>Phim cầu nối chung (${bridges.length} phim)</h2>
            <p class="section-sub">Những bộ phim đồng thời nằm trong Top 20 láng giềng của cả A và B</p>
          </div>
        </div>

        <div class="movie-grid">
          ${
            bridges.length
              ? bridges
                  .map((b) =>
                    renderMovieCardHtml(b, {
                      scorePct: b.avg_similarity * 100,
                      scoreLabel: "Tương đồng TB với A & B",
                      metaLeft: `A: ${(b.similarity_to_a * 100).toFixed(0)}% · B: ${(b.similarity_to_b * 100).toFixed(0)}%`,
                    })
                  )
                  .join("")
              : `<div class="empty-state"><h3>Hai phim không có láng giềng chung trong Top 20</h3><p>Hai tác phẩm thuộc hai cụm khán giả khác biệt rõ rệt — bạn có thể thử đưa cả hai vào tab <strong>Trộn gu AI</strong> để tìm điểm giao mới!</p></div>`
          }
        </div>
      `;
      observeArtworkCards(area);
    } catch (err) {
      area.innerHTML = `<div class="empty-state"><h3>Không thể so sánh</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function initCompareTab() {
    attachAutocomplete($("compareInputA"), $("compareAutoA"), (movie) => {
      state.compareA = movie;
      if ($("compareInputA")) $("compareInputA").value = movie.title;
      updateCompareSlots();
    });

    attachAutocomplete($("compareInputB"), $("compareAutoB"), (movie) => {
      state.compareB = movie;
      if ($("compareInputB")) $("compareInputB").value = movie.title;
      updateCompareSlots();
    });

    $("runCompareBtn")?.addEventListener("click", () => {
      if (state.compareA && state.compareB) {
        runCompare(state.compareA.movie_id, state.compareB.movie_id);
      }
    });

    document.querySelectorAll("[data-compare-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [a, b] = String(btn.dataset.comparePreset || "").split(",").map(Number);
        if (a && b) runCompare(a, b);
      });
    });

    // Support jump from detail page ("So sánh DNA phim này")
    const pendingCompareId = sessionStorage.getItem("moviematch_pending_compare");
    if (pendingCompareId) {
      sessionStorage.removeItem("moviematch_pending_compare");
      const m = state.movieIndex.get(Number(pendingCompareId)) || readJsonStorage("moviematch_pending_compare_obj", null);
      if (m) {
        state.compareA = rememberMovie(m);
        if ($("compareInputA")) $("compareInputA").value = m.title;
        updateCompareSlots();
      }
    }
  }

  /* ------------------------------------------------------------------------
     Tab 4: Dataset Analytics & Algorithm Lab
     ------------------------------------------------------------------------ */

  function renderStatsCharts(data) {
    if (typeof Chart === "undefined") return;
    const textColor = getCssVar("--ink-secondary") || "#94a3b8";
    const gridColor = getCssVar("--border-subtle") || "rgba(148,163,184,0.18)";
    const accent = getCssVar("--accent") || "#e59a24";
    const teal = getCssVar("--teal") || "#2db5c4";
    const surface = getCssVar("--bg-surface-elevated") || "#181c24";
    const ink = getCssVar("--ink-primary") || "#f8fafc";

    const genreCanvas = $("genreStatsChart");
    if (genreCanvas) {
      if (state.genreChart) state.genreChart.destroy();
      const rows = data.top_genres || [];
      state.genreChart = new Chart(genreCanvas, {
        type: "bar",
        data: {
          labels: rows.map((r) => r.genre),
          datasets: [
            {
              label: "Số lượng phim",
              data: rows.map((r) => r.count),
              backgroundColor: accent,
              borderRadius: 6,
              barPercentage: 0.72,
            },
          ],
        },
        options: {
          indexAxis: "y",
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: surface,
              titleColor: ink,
              bodyColor: ink,
              borderColor: gridColor,
              borderWidth: 1,
              callbacks: {
                afterLabel(ctx) {
                  const row = rows[ctx.dataIndex];
                  return row ? `Điểm TB thể loại: ★ ${row.avg_rating}` : "";
                },
              },
            },
          },
          scales: {
            x: { grid: { color: gridColor }, ticks: { color: textColor, font: { family: "JetBrains Mono", size: 11 } } },
            y: { grid: { display: false }, ticks: { color: ink, font: { family: "Be Vietnam Pro", weight: "600", size: 11.5 } } },
          },
        },
      });
    }

    const decadeCanvas = $("decadeStatsChart");
    if (decadeCanvas) {
      if (state.decadeChart) state.decadeChart.destroy();
      const rows = data.decades || [];
      state.decadeChart = new Chart(decadeCanvas, {
        type: "bar",
        data: {
          labels: rows.map((r) => r.decade),
          datasets: [
            {
              label: "Số phim phát hành",
              data: rows.map((r) => r.count),
              backgroundColor: teal,
              borderRadius: 7,
              maxBarThickness: 42,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: surface,
              titleColor: ink,
              bodyColor: ink,
              borderColor: gridColor,
              borderWidth: 1,
            },
          },
          scales: {
            x: { grid: { display: false }, ticks: { color: ink, font: { family: "JetBrains Mono", size: 11.5 } } },
            y: { grid: { color: gridColor }, ticks: { color: textColor, font: { family: "JetBrains Mono", size: 11 } } },
          },
        },
      });
    }
  }

  function renderRankedList(el, items) {
    if (!el) return;
    if (!items || !items.length) {
      el.innerHTML = `<div class="empty-mini">Chưa có dữ liệu.</div>`;
      return;
    }
    el.innerHTML = items
      .map(
        (m, idx) => `
        <a class="ranked-row" href="/recommendations/${m.movie_id}">
          <span class="ranked-left">
            <span class="ranked-idx">#${idx + 1}</span>
            <span class="ranked-title">${escapeHtml(m.title)}</span>
          </span>
          <span class="ranked-right">&#9733; ${Number(m.average_rating).toFixed(2)} &middot; ${m.rating_count}</span>
        </a>
      `
      )
      .join("");
  }

  async function loadStatsTab(force = false) {
    if (state.statsData && !force) {
      renderStatsCharts(state.statsData);
      return;
    }
    try {
      const data = await fetchJson("/api/stats");
      state.statsData = data;
      const s = data.summary || {};

      $("statTotalMovies").textContent = (s.total_movies || 0).toLocaleString("vi-VN");
      $("statTotalRatings").textContent = `Tổng lượt đánh giá: ${(s.total_ratings || 0).toLocaleString("vi-VN")}`;
      $("statCoveredMovies").textContent = (s.covered_movies || 0).toLocaleString("vi-VN");
      $("statCoveragePct").textContent = `Độ phủ (≥10 rating): ${s.coverage_pct || 0}% kho phim`;
      $("statTotalEdges").textContent = (s.total_edges || 0).toLocaleString("vi-VN");
      $("statAvgSim").textContent = `Similarity TB: ${Number(s.avg_similarity || 0).toFixed(4)}`;
      $("statGlobalMean").textContent = `★ ${Number(s.global_mean_rating || 0).toFixed(2)}`;
      $("statAvgCommon").textContent = `TB người chung / cặp: ${Number(s.avg_common_raters || 0).toFixed(1)}`;

      if ($("statsClassicsPill")) $("statsClassicsPill").textContent = `Top ${(data.top_classics || []).length}`;
      if ($("statsHiddenGemsPill")) $("statsHiddenGemsPill").textContent = `Top ${(data.hidden_gems || []).length}`;
      renderRankedList($("statsClassicsList"), data.top_classics);
      renderRankedList($("statsHiddenGemsList"), data.hidden_gems);
      renderStatsCharts(data);
    } catch (err) {
      showToast(`Không tải được thống kê: ${err.message}`);
    }
  }

  /* ------------------------------------------------------------------------
     Tab 5: Personal Watchlist & Recent History
     ------------------------------------------------------------------------ */

  function renderWatchlistTab() {
    const wGrid = $("watchlistGrid");
    const rGrid = $("recentHistoryGrid");
    const wCount = $("watchlistCountPill");
    const wSub = $("watchlistSub");

    if (wCount) wCount.textContent = `${state.watchlist.length} phim`;
    if (wSub) {
      wSub.textContent = state.watchlist.length
        ? `Bạn đang lưu ${state.watchlist.length} bộ phim yêu thích để xem sau hoặc trộn gu`
        : "Chưa có phim nào được lưu";
    }

    if (wGrid) {
      wGrid.innerHTML = state.watchlist.length
        ? state.watchlist.map((m) => renderMovieCardHtml(m)).join("")
        : `<div class="empty-state"><h3>Tủ phim của bạn đang trống</h3><p>Bấm nút <strong>&#9734; Lưu</strong> trên bất kỳ bộ phim nào để thêm vào danh sách xem sau.</p></div>`;
      observeArtworkCards(wGrid);
    }

    if (rGrid) {
      rGrid.innerHTML = state.recent.length
        ? state.recent.map((m) => renderMovieCardHtml(m)).join("")
        : `<div class="empty-state"><h3>Chưa có lịch sử xem</h3><p>Khi bạn mở trang chi tiết gợi ý của một bộ phim, phim đó sẽ tự lưu ở đây.</p></div>`;
      observeArtworkCards(rGrid);
    }
  }

  function exportWatchlistCsv() {
    if (!state.watchlist.length) {
      showToast("Tủ phim đang trống, chưa có gì để xuất.");
      return;
    }
    const rows = ["movie_id,title,genres,year,average_rating,rating_count"];
    for (const m of state.watchlist) {
      rows.push(
        [m.movie_id, m.title, m.genres, m.year || "", m.average_rating, m.rating_count]
          .map((v) => `"${String(v).replaceAll('"', '""')}"`)
          .join(",")
      );
    }
    const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "moviematch-watchlist.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Đã xuất tệp moviematch-watchlist.csv thành công!");
  }

  function initWatchlistTab() {
    $("mixFromWatchlistBtn")?.addEventListener("click", () => {
      if (!state.watchlist.length) {
        showToast("Hãy lưu ít nhất 1 phim vào Tủ phim trước.");
        return;
      }
      state.mixerSeeds = state.watchlist.slice(0, 5).map((m) => ({ ...m, weight: 1.5 }));
      writeJsonStorage(STORAGE.mixer, state.mixerSeeds);
      updateTabBadges();
      switchTab("mixer");
      runMixer();
      showToast(`Đã đưa ${state.mixerSeeds.length} phim từ Tủ phim vào Trộn gu AI!`);
    });

    $("exportWatchlistBtn")?.addEventListener("click", exportWatchlistCsv);

    $("clearWatchlistBtn")?.addEventListener("click", () => {
      state.watchlist = [];
      writeJsonStorage(STORAGE.watchlist, []);
      updateTabBadges();
      renderWatchlistTab();
      showToast("Đã làm trống Tủ phim.");
    });

    $("clearRecentBtn")?.addEventListener("click", () => {
      state.recent = [];
      writeJsonStorage(STORAGE.recent, []);
      renderWatchlistTab();
      showToast("Đã xóa lịch sử xem gần đây.");
    });
  }

  /* ------------------------------------------------------------------------
     Detail Recommendations Page & Interactive SVG Constellation Graph
     ------------------------------------------------------------------------ */

  function smartShortTitle(title) {
    const clean = String(title || "").replace(/\s*\(\d{4}\)\s*$/, "").trim();
    if (clean.length <= 22) return clean;
    const colonIdx = clean.indexOf(":");
    if (colonIdx > 0 && colonIdx < clean.length - 3) {
      const sub = clean.slice(colonIdx + 1).trim();
      const cleanedSub = sub.replace(/^The\s+/i, "");
      if (cleanedSub.length <= 22) return cleanedSub;
      return `${cleanedSub.slice(0, 21)}…`;
    }
    return `${clean.slice(0, 21)}…`;
  }

  function renderConstellationGraph(movie, recs) {
    const svg = $("constellationSvg");
    const tooltip = $("graphTooltip");
    const stage = $("constellationStage");
    if (!svg || !movie) return;

    const nodes = (recs || []).slice(0, 16);
    const cx = 460;
    const cy = 260;

    if (!nodes.length) {
      svg.innerHTML = `<text x="${cx}" y="${cy}" text-anchor="middle" fill="currentColor" opacity="0.6">Chưa có kết nối tương đồng để vẽ bản đồ.</text>`;
      return;
    }

    const sims = nodes.map((n) => Number(n.similarity || 0));
    const maxSim = Math.max(...sims, 0.01);
    const minSim = Math.min(...sims, 0);
    const span = Math.max(maxSim - minSim, 0.04);

    const accent = getCssVar("--accent") || "#e59a24";
    const accentInk = getCssVar("--accent-ink") || "#111318";
    const teal = getCssVar("--teal") || "#2db5c4";
    const canvasBg = getCssVar("--bg-canvas") || "#101319";
    const ringStroke = state.theme === "light" ? "rgba(100, 116, 139, 0.24)" : "rgba(148, 163, 184, 0.20)";
    const ink = getCssVar("--ink-primary") || "#f8fafc";
    const muted = getCssVar("--ink-secondary") || "#94a3b8";

    let markup = "";
    // Concentric subtle orbit rings
    for (const r of [96, 158, 218]) {
      markup += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${ringStroke}" stroke-dasharray="4 5" stroke-width="1" />`;
    }

    function gcd(a, b) {
      return b === 0 ? a : gcd(b, a % b);
    }
    let spokeStep = 1;
    if (nodes.length >= 6) {
      for (let s = Math.max(3, Math.floor(nodes.length / 3)); s < nodes.length; s++) {
        if (gcd(s, nodes.length) === 1) {
          spokeStep = s;
          break;
        }
      }
    }

    // Compute positions: closer to center = higher similarity; interleaved spokes prevent adjacent collisions
    const positioned = nodes.map((item, idx) => {
      const spoke = (idx * spokeStep) % nodes.length;
      const angle = (spoke / nodes.length) * Math.PI * 2 - Math.PI / 2;
      const norm = (Number(item.similarity || 0) - minSim) / span; // 0..1 (1 = highest)
      const radius = 216 - norm * 108;
      const x = cx + Math.cos(angle) * radius * 1.48;
      const y = cy + Math.sin(angle) * radius * 0.94;
      const nodeR = Math.min(19, Math.max(13, 11 + Math.sqrt(Number(item.rating_count || 10)) * 0.5));
      return { item, x, y, nodeR, angle, norm, rank: item.rank ?? idx + 1 };
    });

    // Draw edges first
    for (const p of positioned) {
      const width = Math.max(1.2, Math.min(3.8, 1.2 + p.norm * 2.4));
      const opacity = (0.20 + p.norm * 0.54).toFixed(2);
      markup += `<line x1="${cx}" y1="${cy}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}" stroke="${teal}" stroke-opacity="${opacity}" stroke-width="${width.toFixed(1)}" />`;
    }

    // Satellite Movie Nodes with hemisphere-aware outward labels (zero overlaps)
    for (const p of positioned) {
      const label = smartShortTitle(p.item.title);
      const cosA = Math.cos(p.angle);
      const sinA = Math.sin(p.angle);
      let lx = p.x;
      let ly = p.y;
      let anchor = "middle";

      if (cosA > 0.42) {
        lx = p.x + p.nodeR + 8;
        ly = p.y + 4;
        anchor = "start";
      } else if (cosA < -0.42) {
        lx = p.x - p.nodeR - 8;
        ly = p.y + 4;
        anchor = "end";
      } else if (sinA < 0) {
        ly = p.y - p.nodeR - 9;
      } else {
        ly = p.y + p.nodeR + 16;
      }

      const fillAlpha = state.theme === "light" ? "0.18" : "0.24";
      markup += `
        <g class="graph-node" data-node-id="${p.item.movie_id}">
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.nodeR.toFixed(1)}" fill="${canvasBg}" />
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.nodeR.toFixed(1)}" fill="${teal}" fill-opacity="${fillAlpha}" stroke="${teal}" stroke-width="2" />
          <text x="${p.x.toFixed(1)}" y="${(p.y + 3.5).toFixed(1)}" text-anchor="middle" fill="${ink}" font-family="JetBrains Mono, monospace" font-size="10" font-weight="700">#${p.rank}</text>
          <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="${muted}" stroke="${canvasBg}" stroke-width="4.5" paint-order="stroke" font-family="Be Vietnam Pro, sans-serif" font-size="10.5" font-weight="600">${escapeHtml(label)}</text>
        </g>
      `;
    }

    // Center Hero Node
    const centerLabel = smartShortTitle(movie.title);
    markup += `
      <g>
        <circle cx="${cx}" cy="${cy}" r="38" fill="${accent}" fill-opacity="0.16" />
        <circle cx="${cx}" cy="${cy}" r="27" fill="${accent}" />
        <text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="${accentInk}" font-family="JetBrains Mono, monospace" font-size="11" font-weight="800">★ ${Number(movie.average_rating || 0).toFixed(1)}</text>
        <text x="${cx}" y="${cy + 48}" text-anchor="middle" fill="${ink}" stroke="${canvasBg}" stroke-width="5" paint-order="stroke" font-family="Be Vietnam Pro, sans-serif" font-size="12" font-weight="800">${escapeHtml(centerLabel)}</text>
      </g>
    `;

    svg.innerHTML = markup;

    const byId = new Map(nodes.map((n) => [Number(n.movie_id), n]));
    svg.querySelectorAll(".graph-node[data-node-id]").forEach((g) => {
      const id = Number(g.dataset.nodeId);
      const item = byId.get(id);
      if (!item) return;

      g.addEventListener("mouseenter", (e) => {
        if (!tooltip || !stage) return;
        tooltip.innerHTML = `
          <strong style="display:block;margin-bottom:3px">${escapeHtml(item.title)}</strong>
          <div style="color:var(--ink-secondary);margin-bottom:4px">${escapeHtml(String(item.genres || "").replaceAll("|", " · "))}</div>
          <div style="font-family:var(--font-mono);color:var(--accent)">
            Tương đồng: ${(Number(item.similarity) * 100).toFixed(1)}% · ★ ${Number(item.average_rating).toFixed(2)}
          </div>
          <div style="font-size:0.72rem;color:var(--ink-muted);margin-top:3px">Bấm để chuyển sang phim này &rarr;</div>
        `;
        tooltip.classList.remove("hidden");
        const rect = stage.getBoundingClientRect();
        tooltip.style.left = `${Math.min(rect.width - 250, Math.max(12, e.clientX - rect.left + 14))}px`;
        tooltip.style.top = `${Math.min(rect.height - 110, Math.max(12, e.clientY - rect.top - 16))}px`;
      });

      g.addEventListener("mouseleave", () => tooltip?.classList.add("hidden"));
      g.addEventListener("click", () => {
        window.location.href = `/recommendations/${id}`;
      });
    });
  }

  function hydrateDetailHero(movie) {
    if (!movie || !movie.movie_id) return;

    let currentBackdropUrl = "";
    let currentPosterUrl = "";
    let currentTrailerArt = null;

    const posterArt = $("detailPosterArt");
    const posterImg = $("detailPosterImg");
    const hero = $("detailHero");
    const bgImg = $("detailBackdropImg");
    const expandBtn = $("detailExpandBackdropBtn");
    const trailerBtn = $("detailTrailerBtn");

    posterArt?.addEventListener("click", () => {
      const target = currentBackdropUrl || currentPosterUrl;
      if (target) openBackdropLightbox(movie.title, target);
    });

    expandBtn?.addEventListener("click", () => {
      if (currentBackdropUrl) openBackdropLightbox(movie.title, currentBackdropUrl);
    });

    trailerBtn?.addEventListener("click", () => {
      if (currentTrailerArt) openTrailerModal(movie.title, currentTrailerArt);
    });

    function applyDetailArt(art) {
      if (!art) return;
      const posterUrl = art.poster_url || art.backdrop_url;
      const backdropUrl = art.backdrop_url || art.poster_url;

      if (posterArt && posterImg && posterUrl && currentPosterUrl !== posterUrl) {
        currentPosterUrl = posterUrl;
        posterImg.onload = () => {
          posterArt.classList.add("has-photo");
          posterArt.style.cursor = "zoom-in";
        };
        posterImg.onerror = () => {
          posterArt.classList.remove("has-photo");
        };
        posterImg.src = posterUrl;
        if (posterImg.complete && posterImg.naturalWidth > 0) {
          posterArt.classList.add("has-photo");
          posterArt.style.cursor = "zoom-in";
        }
      }

      if (hero && bgImg && backdropUrl && currentBackdropUrl !== backdropUrl) {
        currentBackdropUrl = backdropUrl;
        bgImg.onload = () => {
          hero.classList.add("has-backdrop");
        };
        bgImg.src = backdropUrl;
        if (bgImg.complete && bgImg.naturalWidth > 0) {
          hero.classList.add("has-backdrop");
        }
        expandBtn?.classList.remove("hidden");
      }

      const runtimeChip = $("detailRuntimeChip");
      if (runtimeChip && art.runtime_min) {
        runtimeChip.textContent = `${art.runtime_min} phút`;
        runtimeChip.classList.remove("hidden");
      }

      const taglineEl = $("detailTagline");
      if (taglineEl && art.tagline) {
        taglineEl.textContent = `“${art.tagline}”`;
        taglineEl.classList.remove("hidden");
      }

      const castEl = $("detailCast");
      if (castEl && art.cast) {
        castEl.textContent = `Diễn viên: ${art.cast}`;
        castEl.classList.remove("hidden");
      }

      const overviewEl = $("detailOverview");
      if (overviewEl && art.overview) {
        overviewEl.textContent = art.overview;
        overviewEl.classList.remove("hidden");
      }

      if (trailerBtn && (art.youtube_key || art.preview_url)) {
        currentTrailerArt = art;
        trailerBtn.classList.remove("hidden");
      }
    }

    // 0ms instant paint if user clicked from Discover / Mixer / Watchlist
    const cached = getCachedArtwork(movie.movie_id);
    if (cached) {
      applyDetailArt(cached);
    }

    // Fetch full detail artwork + plot synopsis (?detail=1)
    fetchMovieArtwork(movie.movie_id, true, true).then(applyDetailArt);
  }

  function initDetailPage() {
    const rawEl = $("recPageData");
    if (!rawEl) return;

    let data = null;
    try {
      data = JSON.parse(rawEl.textContent || "{}");
    } catch (_) {
      return;
    }

    const movie = rememberMovie(data.movie);
    const recs = (data.recommendations || []).map((r, idx) => {
      const base = rememberMovie(r);
      return {
        ...r,
        ...base,
        similarity: Number(r.similarity ?? 0),
        common_raters: Number(r.common_raters ?? 0),
        rank: Number(r.rank ?? idx + 1),
      };
    });
    state.detailGraphData = { movie, recs };
    if (movie) {
      recordRecentMovie(movie);
      hydrateDetailHero(movie);
    }

    $("detailAddMixerBtn")?.addEventListener("click", () => addMovieToMixer(movie));
    $("detailWatchlistBtn")?.addEventListener("click", () => toggleWatchlist(movie));

    $("detailCompareBtn")?.addEventListener("click", () => {
      sessionStorage.setItem("moviematch_pending_compare", String(movie.movie_id));
      writeJsonStorage("moviematch_pending_compare_obj", movie);
      window.location.href = "/#compare";
    });

    $("detailShareBtn")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        showToast("Đã sao chép đường dẫn chia sẻ phim!");
      } catch (_) {
        showToast(window.location.href);
      }
    });

    // Sub-tabs (Cards vs SVG Constellation)
    document.querySelectorAll("[data-detail-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.dataset.detailView;
        document.querySelectorAll("[data-detail-view]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        $("detailViewList")?.classList.toggle("active", view === "list");
        $("detailViewGraph")?.classList.toggle("active", view === "graph");
        if (view === "graph") {
          renderConstellationGraph(movie, recs);
        }
      });
    });

    // Client-side filter & sort of recommendation cards
    const genreSelect = $("detailGenreFilter");
    const sortSelect = $("detailSortSelect");
    const recGrid = $("detailRecGrid");

    function filterAndSortRecs() {
      if (!recGrid) return;
      const g = genreSelect?.value || "";
      const sort = sortSelect?.value || "rank";
      const cards = Array.from(recGrid.querySelectorAll(".rec-card"));

      for (const card of cards) {
        const genres = String(card.dataset.genres || "").split("|");
        card.classList.toggle("hidden", Boolean(g && !genres.includes(g)));
      }

      cards.sort((a, b) => {
        if (sort === "common") return Number(b.dataset.common) - Number(a.dataset.common);
        if (sort === "rating") return Number(b.dataset.rating) - Number(a.dataset.rating);
        if (sort === "year") return Number(b.dataset.year) - Number(a.dataset.year);
        return Number(a.dataset.rank) - Number(b.dataset.rank);
      });

      for (const card of cards) {
        recGrid.appendChild(card);
      }
    }

    genreSelect?.addEventListener("change", filterAndSortRecs);
    sortSelect?.addEventListener("change", filterAndSortRecs);

    if (recGrid) {
      observeArtworkCards(recGrid);
    }
  }

  /* ------------------------------------------------------------------------
     Global Event Delegation & Bootstrap
     ------------------------------------------------------------------------ */

  function bindGlobalEvents() {
    $("themeToggleBtn")?.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    });

    // Media Modal (Trailer / Fullscreen Backdrop Lightbox)
    $("mediaModalClose")?.addEventListener("click", closeMediaModal);
    $("mediaModalBackdrop")?.addEventListener("click", closeMediaModal);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeMediaModal();
    });

    // Feeling Lucky random movie launcher
    $("luckyHeaderBtn")?.addEventListener("click", async () => {
      try {
        const data = await fetchJson("/api/movies/browse?sort=random&limit=1");
        const pick = data.movies?.[0];
        if (pick) {
          window.location.href = `/recommendations/${pick.movie_id}`;
        } else {
          showToast("Chưa có dữ liệu phim trong database.");
        }
      } catch (err) {
        showToast(`Không thể mở phim ngẫu nhiên: ${err.message}`);
      }
    });

    // Main tab bar clicks
    document.querySelectorAll("#mainTabRail .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    window.addEventListener("resize", () => {
      const activeBtn = document.querySelector("#mainTabRail .tab-btn.active");
      if (activeBtn) positionTabSlider(activeBtn);
    });

    // Delegated quick-action buttons on all cards
    document.addEventListener("click", (e) => {
      const btn = e.target.closest(".quick-btn[data-action]");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();

      const id = Number(btn.dataset.movieId);
      const movie = state.movieIndex.get(id);
      if (!movie) return;

      if (btn.dataset.action === "toggle-watchlist") {
        toggleWatchlist(movie);
      } else if (btn.dataset.action === "add-mixer") {
        addMovieToMixer(movie);
      }
    });

    $("refreshStatsBtn")?.addEventListener("click", () => {
      loadStatsTab(true);
      showToast("Đã làm mới số liệu từ PostgreSQL.");
    });
  }

  async function initMovieAuthHeader() {
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (!res.ok) return;
      const data = await res.json();
      if (data.authenticated && data.user) {
        const chip = $("movieUserChip");
        const label = $("movieUserLabel");
        const logoutBtn = $("movieLogoutBtn");
        if (label) label.textContent = data.user.full_name || data.user.email;
        chip?.classList.remove("hidden");
        logoutBtn?.classList.remove("hidden");
        logoutBtn?.addEventListener("click", async () => {
          try {
            await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
          } catch (_) {}
          window.location.href = "/login";
        });
      }
    } catch (_) {}
  }

  function init() {
    loadArtworkCache();
    state.watchlist = readJsonStorage(STORAGE.watchlist, []);
    state.recent = readJsonStorage(STORAGE.recent, []);
    state.mixerSeeds = readJsonStorage(STORAGE.mixer, []);
    state.watchlist.forEach(rememberMovie);
    state.recent.forEach(rememberMovie);
    state.mixerSeeds.forEach(rememberMovie);
    indexServerRenderedCards();

    const savedTheme = readJsonStorage(STORAGE.theme, "dark");
    applyTheme(savedTheme);
    bindGlobalEvents();
    initMovieAuthHeader();
    updateTabBadges();

    if (state.page === "home") {
      initDiscoverTab();
      initMixerTab();
      initCompareTab();
      initWatchlistTab();

      const hashTab = window.location.hash.replace(/^#/, "");
      const initialTab = ["discover", "mixer", "compare", "stats", "watchlist"].includes(hashTab)
        ? hashTab
        : "discover";
      switchTab(initialTab, false);

      observeArtworkCards(document);
      primeHomeHeroFromFirstCard();
    } else {
      // Detail page: highlight Discover gently without jumping away
      const activeBtn = document.querySelector('#mainTabRail .tab-btn[data-tab="discover"]');
      if (activeBtn) requestAnimationFrame(() => positionTabSlider(activeBtn));
      initDetailPage();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
