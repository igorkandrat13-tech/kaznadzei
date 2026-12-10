const telegram = window.Telegram?.WebApp;
const nativeBack = telegram?.isVersionAtLeast('6.1') ? telegram.BackButton : null;
const api = '/api/telegram/supply/mini-app/requests';
const sources = { workshop: 'Цех', material: 'Расходники', package: 'Комплектация' };
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const byId = id => document.getElementById(id);
const tabs = document.querySelectorAll('[data-status]');
const scroll = byId('content');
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
const completionForm = byId('completion-form');
const commentInput = byId('completion-comment');
const completeDetail = byId('complete-detail');
const detailMessage = byId('detail-message');
const completionConfirm = byId('completion-confirm');
const pendingCompletions = new Set();

let requests = [];
let status = 'open';
let visible = [];
let selectedIndex = -1;
let listScroll = 0;
let selectedKey;
let completionChoice;
let thumbnailObserver;
let thumbnails;
let detailPhoto;
let expandFrame;
let expandRetry;

function resumeViewport() {
  cancelAnimationFrame(expandFrame);
  clearTimeout(expandRetry);
  if (document.hidden || telegram.isActive === false) return;
  expandFrame = requestAnimationFrame(() => {
    if (document.hidden || telegram.isActive === false) return;
    telegram.expand();
    // The host can ignore the first request while restoring its sheet.
    expandRetry = setTimeout(() => {
      if (document.hidden || telegram.isActive === false) return;
      if (telegram.isExpanded === false || window.innerHeight < 160 || telegram.viewportHeight < 160) {
        telegram.expand();
      }
    }, 350);
  });
}

async function request(path, options = {}) {
  const headers = { Authorization: 'tma ' + telegram.initData };
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    ...options,
    headers,
    cache: 'no-store',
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

function showMessage(element, text) {
  element.textContent = text;
  element.hidden = !text;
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
  const response = await request(url, { signal: scope.signal });
  return scope.add(await response.blob());
}

function renderList() {
  visible = requests.filter(item => item.status === status);
  const openCount = requests.filter(item => item.status === 'open').length;
  byId('open-count').textContent = openCount;
  byId('completed-count').textContent = requests.length - openCount;
  showMessage(message, visible.length ? '' : (status === 'open' ? 'Открытых заявок нет.' : 'Выполненных заявок пока нет.'));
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
    const card = node('article', 'request-card');
    const open = node('button', 'request-open');
    open.type = 'button';
    open.dataset.requestKey = item.key;
    const label = node('span', 'request-text');
    const kicker = node('span', 'kicker');
    if (item.number) kicker.append(node('strong', '', '№ ' + item.number));
    kicker.append(node('span', 'badge badge-' + item.source, sources[item.source]));
    label.append(kicker, node('span', 'request-name', item.title));
    const meta = orderLabel(item) || item.author;
    if (meta) label.append(node('span', 'request-meta', meta));
    if (item.photos.length && thumbnailObserver) {
      const thumbnail = node('img', 'thumb');
      thumbnail.alt = '';
      thumbnail.dataset.index = index;
      open.append(thumbnail);
      thumbnailObserver.observe(thumbnail);
    }
    open.append(label);
    open.addEventListener('click', () => {
      listScroll = scroll.scrollTop;
      showDetail(index);
    });
    card.append(open);
    if (item.status === 'open') {
      const complete = node('button', 'complete-button', 'Выполнить');
      complete.type = 'button';
      complete.dataset.completeKey = item.key;
      complete.disabled = pendingCompletions.has(item.key);
      complete.setAttribute('aria-label', 'Выполнить заявку «' + item.title + '»');
      complete.addEventListener('click', () => askToComplete(item, '', complete));
      card.append(complete);
    } else {
      const arrow = node('span', 'request-arrow', '›');
      arrow.setAttribute('aria-hidden', 'true');
      open.append(arrow);
    }
    return card;
  }));
}

function showView(item = null) {
  const inDetail = Boolean(item);
  list.hidden = inDetail;
  detail.hidden = !inDetail;
  byId('request-nav').hidden = !inDetail;
  byId('fallback-back').hidden = !inDetail || Boolean(nativeBack);
  byId('app-label').textContent = inDetail
    ? 'Заявка' + (item.number ? ' № ' + item.number : '')
    : 'Список заявок';
  if (inDetail) nativeBack?.show();
  else nativeBack?.hide();
}

function showList() {
  detailPhoto?.discard();
  showView();
  scroll.scrollTop = listScroll;
  const selectedCard = Array.from(list.querySelectorAll('.request-open')).find(button => button.dataset.requestKey === selectedKey);
  (selectedCard || list).focus({ preventScroll: true });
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

function updateDetailPosition(index) {
  selectedIndex = index;
  previous.disabled = index <= 0;
  next.disabled = index < 0 || index === visible.length - 1;
  byId('request-position').textContent = (index + 1) + ' из ' + visible.length;
}

function showDetail(index, notice = '') {
  const item = visible[index];
  if (!item) return;
  selectedKey = item.key;
  showView(item);
  updateDetailPosition(index);
  const date = Date.parse(item.createdAt);
  byId('detail-author').textContent = item.author || 'Не указан';
  byId('detail-created').textContent = Number.isNaN(date) ? 'Дата неизвестна' : dateFormat.format(date);
  const title = byId('detail-title');
  title.textContent = item.title;
  byId('detail-description').textContent = item.description || '';
  byId('detail-description').hidden = !item.description;
  const order = orderLabel(item).replace(/^Заказ /, '');
  byId('detail-order').textContent = order;
  byId('detail-metadata').hidden = !order;
  completionForm.hidden = item.status !== 'open';
  commentInput.value = '';
  completeDetail.dataset.completeKey = item.key;
  completeDetail.disabled = pendingCompletions.has(item.key);
  byId('saved-comment').textContent = item.completionComment || '';
  byId('completion-note').hidden = item.status !== 'completed' || !item.completionComment;
  showMessage(detailMessage, notice);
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

function askToComplete(item, comment, button) {
  if (item?.status !== 'open' || completionChoice || pendingCompletions.has(item.key)) return;
  completionChoice = { item, comment, button };
  byId('completion-confirm-title').textContent = item.number
    ? 'Выполнить заявку № ' + item.number + '?'
    : 'Выполнить заявку?';
  byId('completion-confirm-name').textContent = item.title;
  completionConfirm.returnValue = '';
  completionConfirm.showModal();
  nativeBack?.show();
}

async function completeRequest(item, comment, button) {
  if (item?.status !== 'open' || pendingCompletions.has(item.key)) return;
  pendingCompletions.add(item.key);
  button.disabled = true;
  const ownDetail = () => !detail.hidden && selectedKey === item.key;
  showMessage(ownDetail() ? detailMessage : message, '');
  try {
    const response = await request(api + '/' + encodeURIComponent(item.key) + '/complete', {
      method: 'PATCH',
      body: JSON.stringify({ comment }),
    });
    const result = await response.json();
    item.status = result.status;
    item.completionComment = result.completionComment;
    const notice = {
      sent: 'Заявка выполнена. Автору отправлено уведомление.',
      unavailable: 'Заявка выполнена. Для автора нет доступного чата в Telegram.',
      failed: 'Заявка выполнена. Telegram не подтвердил отправку уведомления.',
      unchanged: 'Заявка уже выполнена.',
    }[result.notification] || 'Заявка выполнена.';
    const keepCard = ownDetail();
    if (keepCard) {
      status = 'completed';
      listScroll = 0;
    }
    renderList();
    const index = visible.findIndex(request => request.key === selectedKey);
    if (keepCard) showDetail(index, notice);
    else if (!detail.hidden) updateDetailPosition(index);
    else showMessage(message, notice);
  } catch (error) {
    showMessage(ownDetail() ? detailMessage : message, error.message || 'Не удалось выполнить заявку.');
  } finally {
    pendingCompletions.delete(item.key);
    document.querySelectorAll('[data-complete-key]').forEach(control => {
      if (control.dataset.completeKey === item.key) control.disabled = false;
    });
  }
}

function goBack() {
  if (completionConfirm.open) completionConfirm.close();
  else if (viewer.open) viewer.close();
  else if (!detail.hidden) showList();
}

async function start() {
  if (!telegram?.initData) {
    showMessage(message, 'Откройте «Список заявок» в личном чате с ботом снабжения.');
    return;
  }
  retry.hidden = true;
  showMessage(message, 'Загрузка заявок…');
  try {
    const response = await request(api);
    const result = await response.json();
    requests = result.items;
    const key = new URLSearchParams(location.search).get('request');
    const target = requests.find(item => item.key === key);
    if (target) status = target.status;
    byId('list-tabs').hidden = false;
    renderList();
    if (target) showDetail(visible.indexOf(target));
    else if (key) showMessage(message, 'Заявка не найдена. Открыт список доступных заявок.');
  } catch (error) {
    showMessage(message, error.message || 'Не удалось загрузить заявки.');
    retry.hidden = false;
  }
}

tabs.forEach(tab => tab.addEventListener('click', () => {
  status = tab.dataset.status;
  renderList();
  scroll.scrollTop = 0;
}));
completionForm.addEventListener('submit', event => {
  event.preventDefault();
  askToComplete(visible[selectedIndex], commentInput.value, completeDetail);
});
byId('cancel-completion').addEventListener('click', () => completionConfirm.close());
byId('confirm-completion').addEventListener('click', () => completionConfirm.close('complete'));
completionConfirm.addEventListener('close', () => {
  const choice = completionChoice;
  completionChoice = null;
  if (detail.hidden) nativeBack?.hide();
  if (choice && completionConfirm.returnValue === 'complete') {
    completeRequest(choice.item, choice.comment, choice.button);
  }
});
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
  telegram.onEvent('activated', resumeViewport);
  document.addEventListener('visibilitychange', resumeViewport);
  window.addEventListener('focus', resumeViewport);
  telegram.ready();
  telegram.expand();
}
start();
