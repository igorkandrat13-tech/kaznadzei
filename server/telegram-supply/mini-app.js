const telegram = window.Telegram?.WebApp;
const nativeBack = telegram?.isVersionAtLeast('6.1') ? telegram.BackButton : null;
const api = '/api/telegram/supply/mini-app/requests';
const sources = { workshop: 'Цех', material: 'Расходники', package: 'Комплектация' };
const plurals = new Intl.PluralRules('ru');
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const byId = id => document.getElementById(id);
const app = document.querySelector('.app');
const tabs = document.querySelectorAll('[data-status]');
const scroll = byId('content');
const search = byId('search');
const source = byId('source');
const list = byId('list-view');
const message = byId('list-message');
const retry = byId('retry');
const detail = byId('detail-view');
const previous = byId('prev-request');
const next = byId('next-request');
const viewer = byId('photo-viewer');
const detailImage = byId('detail-photo');
const largeImage = byId('large-photo');
const openPhoto = byId('open-photo');
const photoMessage = byId('photo-message');

let requests = [];
let status = 'open';
let visible = [];
let selectedIndex = -1;
let listScroll = 0;
let selectedCard;
let thumbnailObserver;
let thumbnails;
let detailPhoto;
let resumeFrame;

function syncViewport({ isStateStable = true } = {}) {
  if (!isStateStable || document.hidden || telegram.isActive === false) return;
  const height = telegram.viewportStableHeight;
  if (Number.isFinite(height) && height > 0) {
    app.style.setProperty('--supply-viewport-height', height + 'px');
  } else {
    app.style.removeProperty('--supply-viewport-height');
  }
}

function resumeViewport() {
  if (document.hidden || telegram.isActive === false) return;
  syncViewport();
  cancelAnimationFrame(resumeFrame);
  // Give the resumed WebView a paint even when its size has not changed.
  app.classList.add('app-resuming');
  resumeFrame = requestAnimationFrame(() => {
    syncViewport();
    resumeFrame = requestAnimationFrame(() => app.classList.remove('app-resuming'));
  });
}

async function request(path, signal) {
  const response = await fetch(path, {
    headers: { Authorization: 'tma ' + telegram.initData },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.message || 'Не удалось получить данные. Попробуйте ещё раз.');
  }
  return response;
}

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

function normalize(value) {
  return String(value || '').toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/№\s*/g, '').trim();
}

function orderLabel(item) {
  if (!item.orderNumber) return '';
  return 'Заказ № ' + item.orderNumber + (item.itemNumber ? ' · изделие № ' + item.itemNumber : '');
}

function createPhotoScope() {
  const controller = new AbortController();
  const urls = [];
  return {
    signal: controller.signal,
    add: blob => {
      if (controller.signal.aborted) return '';
      const url = URL.createObjectURL(blob);
      urls.push(url);
      return url;
    },
    discard: () => {
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    },
  };
}

async function fetchPhoto(item, photo, scope) {
  const url = api + '/' + encodeURIComponent(item.key) + '/photos/' + encodeURIComponent(photo.id);
  const response = await request(url, scope.signal);
  return scope.add(await response.blob());
}

function renderList() {
  const words = normalize(search.value).split(/\s+/).filter(Boolean);
  visible = requests.filter(item => {
    if (item.status !== status || (source.value !== 'all' && item.source !== source.value)) return false;
    const text = normalize([item.title, item.number, item.author, orderLabel(item)].join(' '));
    return words.every(word => text.includes(word));
  });
  const labels = status === 'open'
    ? { one: 'открытая заявка', few: 'открытые заявки', many: 'открытых заявок' }
    : { one: 'выполненная заявка', few: 'выполненные заявки', many: 'выполненных заявок' };
  message.textContent = visible.length
    ? visible.length + ' ' + (labels[plurals.select(visible.length)] || labels.many)
    : 'Заявки по этим условиям не найдены.';
  tabs.forEach(tab => tab.setAttribute('aria-pressed', String(status === tab.dataset.status)));
  thumbnailObserver?.disconnect();
  thumbnails?.discard();
  const scope = thumbnails = createPhotoScope();
  if ('IntersectionObserver' in window) {
    const items = visible;
    thumbnailObserver = new IntersectionObserver((entries, observer) => {
      if (scope.signal.aborted) return;
      entries.filter(entry => entry.isIntersecting).forEach(({ target }) => {
        observer.unobserve(target);
        const item = items[Number(target.dataset.index)];
        fetchPhoto(item, item.photos[0], scope).then(url => {
          if (url) target.src = url;
        }).catch(() => { target.hidden = true; });
      });
    }, { root: scroll });
  }
  byId('requests').replaceChildren(...visible.map((item, index) => {
    const card = node('button', 'request-card');
    card.type = 'button';
    const label = node('span', 'request-text');
    const kicker = node('span', 'kicker');
    if (item.number) kicker.append(node('strong', '', '№ ' + item.number));
    kicker.append(node('span', 'badge badge-' + item.source, sources[item.source]));
    label.append(kicker, node('span', 'request-name', item.title));
    const meta = orderLabel(item) || item.author;
    if (meta) label.append(node('span', 'request-meta', meta));
    card.append(label);
    if (item.photos.length && thumbnailObserver) {
      const thumbnail = node('img', 'thumb');
      thumbnail.alt = '';
      thumbnail.dataset.index = index;
      card.append(thumbnail);
      thumbnailObserver.observe(thumbnail);
    }
    const arrow = node('span', 'request-arrow', '›');
    arrow.setAttribute('aria-hidden', 'true');
    card.append(arrow);
    card.addEventListener('click', () => {
      listScroll = scroll.scrollTop;
      selectedCard = card;
      showDetail(index);
    });
    return card;
  }));
}

function showView(inDetail) {
  list.hidden = inDetail;
  detail.hidden = !inDetail;
  byId('request-nav').hidden = !inDetail;
  byId('fallback-back').hidden = !inDetail || Boolean(nativeBack);
  byId('app-label').hidden = inDetail && !nativeBack;
  if (inDetail) nativeBack?.show();
  else nativeBack?.hide();
}

function showList() {
  detailPhoto?.discard();
  showView(false);
  scroll.scrollTop = listScroll;
  (selectedCard || byId('list-title')).focus({ preventScroll: true });
}

async function showPhoto(item, photo) {
  detailPhoto?.discard();
  openPhoto.hidden = true;
  photoMessage.hidden = !photo;
  if (!photo) return;
  const scope = detailPhoto = createPhotoScope();
  photoMessage.textContent = 'Загрузка фото…';
  try {
    const url = await fetchPhoto(item, photo, scope);
    if (!url) return;
    detailImage.src = url;
    await detailImage.decode();
    if (scope.signal.aborted) return;
    detailImage.alt = photo.name;
    photoMessage.hidden = true;
    openPhoto.hidden = false;
  } catch {
    if (!scope.signal.aborted) photoMessage.textContent = 'Фото недоступно.';
  }
}

function showDetail(index) {
  const item = visible[index];
  if (!item) return;
  selectedIndex = index;
  showView(true);
  previous.disabled = index === 0;
  next.disabled = index === visible.length - 1;
  byId('request-position').textContent = (index + 1) + ' из ' + visible.length;
  const kicker = byId('detail-kicker');
  const statusLabel = item.status === 'completed' ? 'Выполнена' : 'Открыта';
  kicker.replaceChildren(
    node('strong', '', item.number ? '№ ' + item.number : ''),
    node('span', 'badge badge-' + item.status, statusLabel),
    node('span', 'badge badge-' + item.source, sources[item.source])
  );
  const title = byId('detail-title');
  title.textContent = item.title;
  byId('detail-description').textContent = item.description || '';
  byId('detail-description').hidden = !item.description;
  const date = Date.parse(item.createdAt);
  const rows = [
    ['Автор', item.author || 'Не указан'],
    ['Создана', Number.isNaN(date) ? 'Дата неизвестна' : dateFormat.format(date)],
    ['Заказ', orderLabel(item).replace(/^Заказ /, '')],
  ];
  byId('detail-metadata').replaceChildren(...rows.filter(([, value]) => value).map(([name, value]) => {
    const row = node('div');
    row.append(node('dt', '', name), node('dd', '', value));
    return row;
  }));
  const photoControls = byId('photo-controls');
  photoControls.hidden = item.photos.length < 2;
  photoControls.replaceChildren(...item.photos.map((photo, photoIndex) => {
    const button = node('button', '', 'Фото ' + (photoIndex + 1));
    button.type = 'button';
    button.setAttribute('aria-pressed', String(photoIndex === 0));
    button.addEventListener('click', () => {
      Array.from(photoControls.children).forEach(control => control.setAttribute('aria-pressed', String(control === button)));
      showPhoto(item, photo);
    });
    return button;
  }));
  showPhoto(item, item.photos[0]);
  scroll.scrollTop = 0;
  title.focus({ preventScroll: true });
}

function goBack() {
  if (viewer.open) viewer.close();
  else if (!detail.hidden) showList();
}

async function start() {
  if (!telegram?.initData) {
    message.textContent = 'Откройте «Текущие заявки» в личном чате с ботом снабжения.';
    return;
  }
  retry.hidden = true;
  message.textContent = 'Загрузка заявок…';
  try {
    const response = await request(api);
    const result = await response.json();
    requests = result.items;
    const key = new URLSearchParams(location.search).get('request');
    const target = requests.find(item => item.key === key);
    if (target) status = target.status;
    byId('list-controls').hidden = false;
    renderList();
    if (target) showDetail(visible.indexOf(target));
    else if (key) message.textContent = 'Заявка не найдена. Открыт список доступных заявок.';
  } catch (error) {
    message.textContent = error.message || 'Не удалось загрузить заявки.';
    retry.hidden = false;
  }
}

tabs.forEach(tab => tab.addEventListener('click', () => {
  status = tab.dataset.status;
  renderList();
}));
search.addEventListener('input', renderList);
source.addEventListener('change', renderList);
previous.addEventListener('click', () => showDetail(selectedIndex - 1));
next.addEventListener('click', () => showDetail(selectedIndex + 1));
retry.addEventListener('click', start);
byId('fallback-back').addEventListener('click', goBack);
byId('close-app').addEventListener('click', () => telegram?.close());
byId('close-photo').addEventListener('click', () => viewer.close());
openPhoto.addEventListener('click', () => {
  largeImage.src = detailImage.src;
  largeImage.alt = detailImage.alt;
  viewer.showModal();
});
if (telegram?.initData) {
  byId('close-app').hidden = false;
  nativeBack?.onClick(goBack);
  nativeBack?.hide();
  telegram.onEvent('viewportChanged', syncViewport);
  telegram.onEvent('activated', resumeViewport);
  document.addEventListener('visibilitychange', resumeViewport);
  window.addEventListener('focus', resumeViewport);
  syncViewport();
  telegram.ready();
  telegram.expand();
}
start();
