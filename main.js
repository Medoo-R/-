import Globe from 'globe.gl';
import { feature } from 'topojson-client';

// Multiple mirrors: if the primary server is down or unreachable, we fall
// back to the next one automatically (see fetchWithRetry).
const API_MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://at1.api.radio-browser.info',
  'https://nl1.api.radio-browser.info'
];
const HEADERS = {};
const PALETTE = [
  '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#DDA0DD',
  '#FFD93D', '#6BCB77', '#4D96FF', '#FF9F45', '#C9B1FF',
  '#FF8FAB', '#A0E7E5', '#B4F8C8', '#FBE7C6', '#FFAEBC',
  '#A8D8EA', '#AA96DA', '#FCBAD3', '#FFFFD2', '#A0C4FF'
];

let globe = null;
const markerCache = new Map();

const state = {
  allStations: [],
  filteredStations: [],
  favorites: new Set(JSON.parse(localStorage.getItem('radioGlobeFavorites') || '[]')),
  currentStation: null,
  isPlaying: false,
  audio: new Audio(),
  sleepTimer: null,
  showFavoritesOnly: false,
  filters: { search: '', country: '', genre: '' }
};

const elements = {
  stationGrid: document.getElementById('station-grid'),
  emptyState: document.getElementById('empty-state'),
  stationCount: document.getElementById('station-count'),
  countryFilter: document.getElementById('country-filter'),
  genreFilter: document.getElementById('genre-filter'),
  searchBtn: document.getElementById('search-btn'),
  searchModal: document.getElementById('search-modal'),
  searchInput: document.getElementById('search-input'),
  searchResults: document.getElementById('search-results'),
  globeContainer: document.getElementById('globe-container'),
  globeLoading: document.getElementById('globe-loading'),
  playerName: document.getElementById('player-name'),
  playerMeta: document.getElementById('player-meta'),
  playerFavicon: document.getElementById('player-favicon'),
  faviconPlaceholder: document.getElementById('favicon-placeholder'),
  playBtn: document.getElementById('play-btn'),
  playIcon: document.getElementById('play-icon'),
  pauseIcon: document.getElementById('pause-icon'),
  volume: document.getElementById('volume'),
  favoriteBtn: document.getElementById('favorite-btn'),
  sleepBtn: document.getElementById('sleep-btn'),
  sleepModal: document.getElementById('sleep-modal'),
  sleepIndicator: document.getElementById('sleep-indicator'),
  favoritesToggle: document.getElementById('favorites-toggle')
};

function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Tries each mirror in turn (with a couple of retries per mirror) before
// giving up, so a single dead server doesn't take the whole app down.
async function fetchWithRetry(path, options = {}, retriesPerMirror = 2) {
  let lastErr;
  for (const base of API_MIRRORS) {
    for (let i = 0; i < retriesPerMirror; i++) {
      try {
        const res = await fetch(`${base}${path}`, { ...options, headers: { ...HEADERS, ...options.headers } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (err) {
        lastErr = err;
        if (i < retriesPerMirror - 1) await new Promise(r => setTimeout(r, 600 * Math.pow(2, i)));
      }
    }
  }
  throw lastErr || new Error('All API mirrors failed');
}

function extractPrimaryGenre(tags) {
  if (!tags) return 'Unknown';
  const parts = tags.split(',').map(t => t.trim()).filter(t => t.length > 0);
  return parts[0] || 'Unknown';
}

function extractGenres(tags) {
  if (!tags) return ['Unknown'];
  return tags.split(',').map(t => t.trim()).filter(t => t.length > 0);
}

function genreToColor(genre) {
  const g = (genre || 'Unknown').toLowerCase();
  let hash = 0;
  for (let i = 0; i < g.length; i++) hash = g.charCodeAt(i) + ((hash << 5) - hash);
  return PALETTE[Math.abs(hash) % PALETTE.length];
}

async function loadStations() {
  try {
    elements.stationCount.textContent = 'Loading...';
    const data = await fetchWithRetry(`/json/stations/topclick/500?hidebroken=true`);
    state.allStations = data.filter(s => {
      const hasHttps = (s.url || '').startsWith('https://') || (s.url_resolved || '').startsWith('https://');
      const hasCodec = s.codec && s.codec.trim() !== '' && s.codec.toUpperCase() !== 'UNKNOWN';
      const hasGeo = s.geo_lat != null && s.geo_long != null &&
        !isNaN(s.geo_lat) && !isNaN(s.geo_long) &&
        s.geo_lat >= -90 && s.geo_lat <= 90 &&
        s.geo_long >= -180 && s.geo_long <= 180;
      return hasHttps && hasCodec && hasGeo;
    });
    state.filteredStations = [...state.allStations];
    updateFilterOptions();
    renderStationGrid();
    updateStationCount();
  } catch (err) {
    console.error('Failed to load stations:', err);
    elements.stationCount.textContent = 'Failed to load';
    elements.stationGrid.innerHTML = '';
    elements.emptyState.classList.remove('hidden');
    elements.emptyState.innerHTML = '<p>Failed to load stations. Please refresh the page.</p>';
  }
}

async function registerClick(stationuuid) {
  try { await fetch(`${API_MIRRORS[0]}/json/url/${stationuuid}`, { headers: HEADERS }); } catch (e) {}
}

function matchesSearch(station) {
  const q = state.filters.search.toLowerCase();
  if (!q) return true;
  return station.name?.toLowerCase().includes(q) || station.country?.toLowerCase().includes(q) || station.tags?.toLowerCase().includes(q);
}

function matchesCountry(station) {
  if (!state.filters.country) return true;
  return station.country === state.filters.country;
}

function matchesGenre(station) {
  if (!state.filters.genre) return true;
  return extractGenres(station.tags).includes(state.filters.genre);
}

function matchesFavorite(station) {
  if (!state.showFavoritesOnly) return true;
  return state.favorites.has(station.stationuuid);
}

function getFilteredStations() {
  return state.allStations.filter(s => matchesSearch(s) && matchesCountry(s) && matchesGenre(s) && matchesFavorite(s));
}

function applyFilters() {
  state.filteredStations = getFilteredStations();
  updateStationCount();
  renderStationGrid();
  updateGlobeMarkers();
  updateFilterOptions();
}

function updateFilterOptions() {
  const countryCounts = {};
  state.allStations.forEach(s => {
    if (matchesGenre(s) && matchesSearch(s) && matchesFavorite(s)) countryCounts[s.country] = (countryCounts[s.country] || 0) + 1;
  });
  const countrySelect = elements.countryFilter;
  const currentCountry = countrySelect.value;
  countrySelect.innerHTML = '<option value="">All Countries</option>';
  Object.entries(countryCounts).sort((a, b) => b[1] - a[1]).forEach(([country, count]) => {
    const option = document.createElement('option');
    option.value = country; option.textContent = `${country} (${count})`;
    if (country === currentCountry) option.selected = true;
    countrySelect.appendChild(option);
  });

  const genreCounts = {};
  state.allStations.forEach(s => {
    if (matchesCountry(s) && matchesSearch(s) && matchesFavorite(s)) {
      extractGenres(s.tags).forEach(g => { genreCounts[g] = (genreCounts[g] || 0) + 1; });
    }
  });
  const genreSelect = elements.genreFilter;
  const currentGenre = genreSelect.value;
  genreSelect.innerHTML = '<option value="">All Genres</option>';
  Object.entries(genreCounts).sort((a, b) => b[1] - a[1]).forEach(([genre, count]) => {
    const option = document.createElement('option');
    option.value = genre; option.textContent = `${genre} (${count})`;
    if (genre === currentGenre) option.selected = true;
    genreSelect.appendChild(option);
  });
}

function updateStationCount() {
  elements.stationCount.textContent = `${state.filteredStations.length} stations`;
}

function renderStationGrid() {
  const stations = state.filteredStations;
  if (stations.length === 0) {
    elements.stationGrid.innerHTML = '';
    elements.emptyState.classList.remove('hidden');
    return;
  }
  elements.emptyState.classList.add('hidden');
  elements.stationGrid.innerHTML = stations.map(s => {
    const genre = extractPrimaryGenre(s.tags);
    const color = genreToColor(genre);
    const isFav = state.favorites.has(s.stationuuid);
    const isActive = state.currentStation?.stationuuid === s.stationuuid;
    return `
      <div class="station-card ${isActive ? 'active' : ''}" data-uuid="${s.stationuuid}" style="--card-accent: ${color}">
        <div class="station-card-header">
          <div class="station-name">${escapeHtml(s.name)}</div>
          <button class="station-fav-btn ${isFav ? 'favorited' : ''}" data-uuid="${s.stationuuid}" title="${isFav ? 'Remove favorite' : 'Add favorite'}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
            </svg>
          </button>
        </div>
        <div class="station-meta">
          <div class="genre-dot" style="background: ${color}"></div>
          <span class="station-country">${escapeHtml(s.country || s.countrycode || 'Unknown')}</span>
          <span class="station-genre">${escapeHtml(genre)}</span>
        </div>
      </div>`;
  }).join('');

  elements.stationGrid.querySelectorAll('.station-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.station-fav-btn')) return;
      const station = state.filteredStations.find(s => s.stationuuid === card.dataset.uuid);
      if (station) playStation(station);
    });
  });
  elements.stationGrid.querySelectorAll('.station-fav-btn').forEach(btn => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggleFavorite(btn.dataset.uuid); });
  });
}

function renderSearchResults() {
  const q = state.filters.search.toLowerCase().trim();
  if (!q) { elements.searchResults.innerHTML = '<div class="search-empty">Type to search stations</div>'; return; }
  const matches = state.allStations.filter(s =>
    s.name?.toLowerCase().includes(q) || s.country?.toLowerCase().includes(q) || s.tags?.toLowerCase().includes(q)
  ).slice(0, 20);
  if (matches.length === 0) { elements.searchResults.innerHTML = '<div class="search-empty">No stations found</div>'; return; }
  elements.searchResults.innerHTML = matches.map((s, i) => {
    const genre = extractPrimaryGenre(s.tags);
    const color = genreToColor(genre);
    return `
      <div class="search-result-item ${i === 0 ? 'selected' : ''}" data-uuid="${s.stationuuid}">
        <div class="search-result-dot" style="background: ${color}"></div>
        <div class="search-result-info">
          <div class="search-result-name">${escapeHtml(s.name)}</div>
          <div class="search-result-meta">${escapeHtml(s.country || '')} · ${escapeHtml(genre)}</div>
        </div>
      </div>`;
  }).join('');
  elements.searchResults.querySelectorAll('.search-result-item').forEach(item => {
    item.addEventListener('click', () => {
      const station = state.allStations.find(s => s.stationuuid === item.dataset.uuid);
      if (station) { playStation(station); closeAllModals(); }
    });
  });
}

async function loadWorldData() {
  const res = await fetch('https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json');
  const topology = await res.json();
  return feature(topology, topology.objects.countries);
}

function getMarker(station) {
  if (!markerCache.has(station.stationuuid)) {
    const genre = extractPrimaryGenre(station.tags);
    markerCache.set(station.stationuuid, {
      stationuuid: station.stationuuid, lat: station.geo_lat, lng: station.geo_long,
      name: station.name, country: station.country || station.countrycode || 'Unknown',
      genre: genre, color: genreToColor(genre), isActive: false
    });
  }
  return markerCache.get(station.stationuuid);
}

async function initGlobe() {
  try {
    const worldData = await loadWorldData();
    globe = new Globe(elements.globeContainer)
      .backgroundColor('#ffffff')
      .showAtmosphere(true)
      .atmosphereColor('rgba(180, 200, 230, 0.35)')
      .atmosphereAltitude(0.12)
      .polygonsData(worldData.features)
      .polygonCapColor(() => '#f2f2f2')
      .polygonSideColor(() => '#ffffff')
      .polygonStrokeColor(() => '#e0e0e0')
      .polygonAltitude(0.005)
      .polygonLabel(() => '')
      .pointsData([])
      .pointLat('lat')
      .pointLng('lng')
      .pointColor(d => d.isActive ? '#ff4444' : d.color)
      .pointRadius(d => d.isActive ? 0.55 : 0.32)
      .pointAltitude(0.02)
      .pointLabel(d => `<div style="font-family:Inter,sans-serif;background:rgba(0,0,0,0.82);color:#fff;padding:8px 12px;border-radius:8px;font-size:13px;line-height:1.4;box-shadow:0 4px 12px rgba(0,0,0,0.15);max-width:240px;">
        <div style="font-weight:600;margin-bottom:2px;">${escapeHtml(d.name)}</div>
        <div style="opacity:0.75;font-size:12px;">${escapeHtml(d.country)} · ${escapeHtml(d.genre)}</div>
      </div>`)
      .onPointClick((point) => {
        const station = state.filteredStations.find(s => s.stationuuid === point.stationuuid);
        if (station) playStation(station);
      });

    globe.pointOfView({ lat: 20, lng: 0, altitude: 2.2 });
    globe.controls().autoRotate = true;
    globe.controls().autoRotateSpeed = 0.5;
    globe.controls().enableZoom = true;

    let rotateTimeout;
    const pauseRotate = () => { globe.controls().autoRotate = false; clearTimeout(rotateTimeout); };
    const resumeRotate = () => { rotateTimeout = setTimeout(() => { if (globe) globe.controls().autoRotate = true; }, 5000); };
    elements.globeContainer.addEventListener('mousedown', pauseRotate);
    elements.globeContainer.addEventListener('touchstart', pauseRotate, { passive: true });
    elements.globeContainer.addEventListener('mouseup', resumeRotate);
    elements.globeContainer.addEventListener('touchend', resumeRotate);
    elements.globeLoading.classList.add('hidden');
  } catch (err) {
    console.error('Failed to init globe:', err);
    elements.globeLoading.innerHTML = '<span>Failed to load globe</span>';
  }
}

function updateGlobeMarkers() {
  if (!globe) return;
  globe.pointsData(state.filteredStations.map(s => getMarker(s)));
}

function highlightGlobeMarker(stationuuid) {
  markerCache.forEach((marker, id) => { marker.isActive = id === stationuuid; });
  if (globe) { const data = globe.pointsData(); if (data && data.length) globe.pointsData(data.slice()); }
}

function playStation(station) {
  if (!station) return;
  registerClick(station.stationuuid);
  state.audio.pause();
  state.audio.src = station.url_resolved || station.url;
  state.audio.load();
  state.currentStation = station;
  const playPromise = state.audio.play();
  if (playPromise) playPromise.catch(() => { state.isPlaying = false; updatePlayerUI(); });
  updatePlayerUI();
  highlightActiveCard(station.stationuuid);
  highlightGlobeMarker(station.stationuuid);
  if (globe) globe.pointOfView({ lat: station.geo_lat, lng: station.geo_long, altitude: 1.6 }, 1000);
}

function togglePlay() {
  if (!state.currentStation) return;
  if (state.audio.paused) state.audio.play().catch(console.error); else state.audio.pause();
}

function highlightActiveCard(stationuuid) {
  elements.stationGrid.querySelectorAll('.station-card').forEach(card => {
    card.classList.toggle('active', card.dataset.uuid === stationuuid);
  });
  const activeCard = elements.stationGrid.querySelector(`.station-card[data-uuid="${stationuuid}"]`);
  if (activeCard) activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function updatePlayerUI() {
  if (!state.currentStation) {
    elements.playerName.textContent = 'Select a station';
    elements.playerMeta.textContent = '';
    elements.playerFavicon.style.display = 'none';
    elements.faviconPlaceholder.style.display = 'flex';
    elements.playBtn.disabled = true; elements.favoriteBtn.disabled = true;
    elements.playIcon.classList.remove('hidden'); elements.pauseIcon.classList.add('hidden');
    return;
  }
  const s = state.currentStation;
  elements.playerName.textContent = s.name;
  elements.playerMeta.textContent = `${s.country || s.countrycode || ''} · ${extractPrimaryGenre(s.tags)} · ${s.codec}`;
  elements.playBtn.disabled = false; elements.favoriteBtn.disabled = false;
  if (s.favicon) {
    elements.playerFavicon.src = s.favicon; elements.playerFavicon.style.display = 'block';
    elements.faviconPlaceholder.style.display = 'none';
    elements.playerFavicon.onerror = () => { elements.playerFavicon.style.display = 'none'; elements.faviconPlaceholder.style.display = 'flex'; };
  } else { elements.playerFavicon.style.display = 'none'; elements.faviconPlaceholder.style.display = 'flex'; }
  elements.playIcon.classList.toggle('hidden', state.isPlaying);
  elements.pauseIcon.classList.toggle('hidden', !state.isPlaying);
  const isFav = state.favorites.has(s.stationuuid);
  elements.favoriteBtn.innerHTML = isFav ?
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="#ef4444" stroke="#ef4444" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>` :
    `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
}

function toggleFavorite(stationuuid) {
  if (state.favorites.has(stationuuid)) state.favorites.delete(stationuuid); else state.favorites.add(stationuuid);
  localStorage.setItem('radioGlobeFavorites', JSON.stringify([...state.favorites]));
  renderStationGrid();
  if (state.currentStation?.stationuuid === stationuuid) updatePlayerUI();
}

function setSleepTimer(minutes) {
  if (state.sleepTimer) { clearTimeout(state.sleepTimer); state.sleepTimer = null; }
  if (minutes > 0) {
    state.sleepTimer = setTimeout(() => {
      state.audio.pause();
      state.isPlaying = false;
      updatePlayerUI();
      state.sleepTimer = null;
      elements.sleepIndicator.classList.add('hidden');
      document.querySelectorAll('.sleep-option').forEach(b => b.classList.toggle('active', b.dataset.min === '0'));
    }, minutes * 60 * 1000);
    elements.sleepIndicator.classList.remove('hidden');
  } else { elements.sleepIndicator.classList.add('hidden'); }
}

function openSearchModal() { elements.searchModal.classList.remove('hidden'); elements.searchInput.value = state.filters.search; elements.searchInput.focus(); renderSearchResults(); }
function openSleepModal() { elements.sleepModal.classList.remove('hidden'); }
function closeAllModals() { elements.searchModal.classList.add('hidden'); elements.sleepModal.classList.add('hidden'); }

function setupEventListeners() {
  elements.countryFilter.addEventListener('change', () => { state.filters.country = elements.countryFilter.value; applyFilters(); });
  elements.genreFilter.addEventListener('change', () => { state.filters.genre = elements.genreFilter.value; applyFilters(); });
  elements.searchBtn.addEventListener('click', openSearchModal);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); elements.searchModal.classList.contains('hidden') ? openSearchModal() : closeAllModals(); }
    if (e.key === 'Escape') closeAllModals();
  });
  elements.searchInput.addEventListener('input', (e) => { state.filters.search = e.target.value; renderSearchResults(); applyFilters(); });
  elements.playBtn.addEventListener('click', togglePlay);
  elements.volume.addEventListener('input', (e) => { state.audio.volume = parseFloat(e.target.value); });
  state.audio.volume = parseFloat(elements.volume.value);
  elements.favoriteBtn.addEventListener('click', () => { if (state.currentStation) toggleFavorite(state.currentStation.stationuuid); });
  elements.sleepBtn.addEventListener('click', openSleepModal);
  elements.favoritesToggle.addEventListener('click', () => { state.showFavoritesOnly = !state.showFavoritesOnly; elements.favoritesToggle.classList.toggle('active', state.showFavoritesOnly); applyFilters(); });
  document.querySelectorAll('.sleep-option').forEach(btn => {
    btn.addEventListener('click', () => {
      setSleepTimer(parseInt(btn.dataset.min));
      document.querySelectorAll('.sleep-option').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      setTimeout(closeAllModals, 200);
    });
  });
  document.querySelectorAll('.modal-overlay').forEach(overlay => overlay.addEventListener('click', closeAllModals));
  state.audio.addEventListener('play', () => { state.isPlaying = true; updatePlayerUI(); });
  state.audio.addEventListener('pause', () => { state.isPlaying = false; updatePlayerUI(); });
  state.audio.addEventListener('error', () => {
    state.isPlaying = false;
    updatePlayerUI();
    if (state.currentStation) {
      elements.playerMeta.textContent = 'Playback error \u2014 try another station';
    }
  });
  elements.searchInput.addEventListener('keydown', (e) => {
    const items = elements.searchResults.querySelectorAll('.search-result-item');
    const selected = elements.searchResults.querySelector('.search-result-item.selected');
    let idx = Array.from(items).indexOf(selected);
    if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(idx + 1, items.length - 1); items.forEach((item, i) => item.classList.toggle('selected', i === idx)); if (items[idx]) items[idx].scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(idx - 1, 0); items.forEach((item, i) => item.classList.toggle('selected', i === idx)); if (items[idx]) items[idx].scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[idx]) items[idx].click(); }
  });
}

async function init() {
  setupEventListeners();
  await loadStations();
  await initGlobe();
  updateGlobeMarkers();
}

init();