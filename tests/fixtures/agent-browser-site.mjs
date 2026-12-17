// Synthetic Haohan-like trading site for agent browser tests. Mirrors the
// public templates: Element-style tables redrawn on every change, delayed
// confirm boxes, transfer dialog that rewrites its price once, sessionStorage
// login. Synthetic credentials only; no network.
export const agentSiteFixture = `<!doctype html><html><head><title>Agent site fixture</title><style>
.el-loading-mask{display:block;height:20px;background:#eee}
.el-checkbox__original{position:absolute;opacity:0;width:0;height:0}
</style></head><body><div id="view"></div><script>
const fx = window.__fx = { orders: [], history: [], positions: [], seq: 100, posSeq: 200, tab: 'positions', fillMode: 'rest',
  confirmDelay: 50, tableDelay: 0, noResponse: '', nativeAlert: false, nativeConfirm: '', confirmAnswers: [], popupOnEntry: false, linkPositions: true, historyPageSize: 0, historyPage: 1, redrawOnInput: true, user: 'synthetic-user', entries: 0, exits: 0, cancels: 0, logins: 0,
  transferMode: '', entryConfirmQuantity: 0, stickyCancel: false, transferQuantityRedraw: 0, nativeTransferConfirm: '', loginRedirect: false, transferClicks: 0, selections: 0, selectDelay: 150,
  // Board products; a rebuilt page opens on the stored default product.
  products: [{ code: 'DGKZ', name: '测试商品', last: 100, ask: 101, bid: 100 }, { code: 'XXYZ', name: '其他商品', last: 200, ask: 201, bid: 199 }] };
fx.product = localStorage.getItem('fxDefault') || 'DGKZ';
fx.unavailable = JSON.parse(localStorage.getItem('fxUnavailable') || '[]');
// Account state is shared by every tab of the origin, like one real account.
const KEYS = ['orders', 'history', 'positions', 'seq', 'posSeq', 'entries', 'exits', 'cancels'];
fx.checked = new Set();
function load() { const saved = JSON.parse(localStorage.getItem('fxAccount') || 'null'); if (saved) Object.assign(fx, saved); }
function save() { localStorage.setItem('fxAccount', JSON.stringify(Object.fromEntries(KEYS.map(key => [key, fx[key]])))); }
addEventListener('storage', () => { load(); refresh(); });
load();
const H = (tag, attrs = {}, html = '') => { const n = document.createElement(tag); Object.assign(n, attrs); n.innerHTML = html; return n; };
function notice(text) { document.querySelectorAll('.el-message').forEach(n => n.remove()); document.body.append(H('div', { className: 'el-message' }, text)); }
function sideText(side) { return side === 'BUY' ? '买入' : '卖出'; }
function route() { if (!sessionStorage.getItem('sessionStr') || location.hash !== '#/transcc') renderLogin(); else renderTrade(); }
const productOf = (code) => fx.products.find(item => item.code === code);
addEventListener('hashchange', route);
function renderLogin() {
  if (location.hash !== '#/login') { location.hash = '#/login'; return; }
  // Some deployments bounce a live session away from the login page.
  if (fx.loginRedirect && sessionStorage.getItem('sessionStr')) { location.hash = '#/transcc'; return; }
  const view = document.querySelector('#view');
  view.innerHTML = (fx.expired ? '<p>登录已过期，请重新登录</p>' : '') + '<h4>密码登录</h4><input placeholder="请输入手机号码" type="text"><input placeholder="请输入密码" type="password"><label class="el-checkbox"><input type="checkbox" class="el-checkbox__original">阅读并同意</label><button type="button" class="el-button">登录</button>';
  const inputs = view.querySelectorAll('input:not([type=checkbox])');
  const submit = () => {
    fx.logins++;
    if (!view.querySelector('[type=checkbox]').checked || inputs[0].value !== 'fixture' || inputs[1].value !== 'fixture-password') { notice('账号或密码错误'); return; }
    sessionStorage.setItem('sessionStr', 'synthetic-session'); sessionStorage.setItem('userId', fx.user); fx.expired = false;
    location.hash = '#/transcc';
  };
  view.querySelector('button').onclick = submit;
  for (const input of inputs) input.oninput = () => { const old = view.querySelector('button'); const fresh = old.cloneNode(true); fresh.onclick = submit; old.replaceWith(fresh); };
}
fx.expire = () => { sessionStorage.clear(); fx.expired = true; location.hash = '#/login'; };
const COLUMNS = {
  positions: ['商品名称', '买 | 卖', '订单价格', '存货数量', '冻结数量', '持仓单号', '操作'],
  orders: ['', '委托单号', '商品名称', '买 | 卖', '委托价格', '订立 | 转让', '委托数量', '已成交数量', '未成交数量', '状态', '持仓单号'],
  history: ['委托单号', '商品名称', '买 | 卖', '委托价格', '订立 | 转让', '委托数量', '已成交数量', '未成交数量', '状态', '持仓单号'],
};
function renderTrade() {
  const view = document.querySelector('#view');
  const product = productOf(fx.product);
  view.innerHTML = '<div id="product">' + product.code + ' | ' + product.name + '</div><div id="quote">最新价 ' + product.last + ' 开盘 ' + (product.last - 1) + ' 最高 ' + (product.last + 2) + ' 最低 ' + (product.last - 2) + ' 可用资金 10000</div>'
    + '<div class="el-row"><div class="el-col"><div class="el-select"><input class="el-input__inner" readonly value="' + product.name + '"></div></div><div class="el-col"><span>F10</span></div></div>'
    + '<ul class="el-select-dropdown" style="display:none">' + fx.products.map(item => '<li class="el-select-dropdown__item' + (fx.unavailable.includes(item.code) ? ' is-disabled' : '') + '" data-code="' + item.code + '">' + item.code + ' ' + item.name + '</li>').join('') + '</ul>'
    + '<table id="book"><tr><td>销售① ' + product.ask + ' 20</td></tr><tr><td>采购① ' + product.bid + ' 30</td></tr></table>'
    + '<div class="trade_btn">买入</div><div class="trade_btn">卖出</div><div class="tab_btn">订立</div><div class="tab_btn">转让</div>'
    + ['BUY', 'SELL'].map(side => '<ul class="side" data-side="' + side + '" style="' + (side === 'BUY' ? '' : 'display:none') + '"><li class="left"><ul><li><span>' + (side === 'BUY' ? '买价' : '卖价') + '</span><input type="number"></li><li><span>' + (side === 'BUY' ? '买量' : '卖量') + '</span><input type="number"></li></ul><input type="button" value="' + sideText(side) + '订立"><div class="cotract"><label class="el-checkbox"><input type="checkbox"></label>我已同意</div></li></ul>').join('')
    + '<div id="tabs"><div class="head_l_btns" data-tab="positions">持仓明细</div><div class="head_l_btns" data-tab="orders">当前委托</div><div class="head_l_btns" data-tab="history">历史委托</div></div>'
    + '<section id="account"></section>';
  const menu = view.querySelector('.el-select-dropdown');
  view.querySelector('.el-select input').onclick = () => { menu.style.display = menu.style.display === 'none' ? '' : 'none'; };
  for (const option of menu.querySelectorAll('li')) option.onclick = () => {
    if (option.classList.contains('is-disabled')) return;
    menu.style.display = 'none'; fx.selections++;
    // The board redraws asynchronously after a product switch.
    setTimeout(() => { fx.product = option.dataset.code; renderTrade(); }, fx.selectDelay);
  };
  const [buy, sell] = view.querySelectorAll('.trade_btn');
  buy.onclick = () => showSide('BUY'); sell.onclick = () => showSide('SELL');
  for (const box of view.querySelectorAll('.side')) bindEntry(box);
  for (const tab of view.querySelectorAll('#tabs > div')) tab.onclick = () => openTab(tab.dataset.tab);
  openTab(fx.tab);
}
function showSide(side) { for (const box of document.querySelectorAll('.side')) box.style.display = box.dataset.side === side ? '' : 'none'; }
function bindEntry(box) {
  const side = box.dataset.side;
  const bindButton = () => { box.querySelector('input[type=button]').onclick = () => enter(side, box); };
  bindButton();
  for (const input of box.querySelectorAll('input[type=number]')) input.oninput = () => {
    if (!fx.redrawOnInput) return;
    const old = box.querySelector('input[type=button]'); old.replaceWith(old.cloneNode(true)); bindButton(); fx.redraws = (fx.redraws || 0) + 1;
  };
}
function enter(side, box) {
  if (fx.nativeAlert) alert('请注意交易风险');
  if (fx.nativeConfirm) fx.confirmAnswers.push(confirm(fx.nativeConfirm));
  if (fx.popupOnEntry) window.open('https://smyw.haohandahan.cn/client/#/promo', '_blank');
  if (!box.querySelector('[type=checkbox]').checked) { notice('协议未勾选，提交失败'); return; }
  const [price, quantity] = [...box.querySelectorAll('input[type=number]')].map(input => Number(input.value));
  setTimeout(() => {
    const dialog = H('div', { className: 'el-message-box' }, '确认下单，是否继续？<button>确 定</button><button>取消</button>');
    // A cancel that does not close the box leaves the order one click away.
    dialog.querySelectorAll('button')[1].onclick = () => { if (!fx.stickyCancel) dialog.remove(); };
    if (fx.entryConfirmQuantity) box.querySelectorAll('input[type=number]')[1].value = String(fx.entryConfirmQuantity);
    dialog.querySelector('button').onclick = () => {
      dialog.remove(); load(); fx.entries++; save();
      if (fx.noResponse === 'drop') return;
      const order = addOrder({ side, price, quantity, kind: '订立' });
      if (fx.noResponse !== 'silent') notice('委托成功');
      if (fx.fillMode === 'instant') fx.fill(order.id, quantity);
    };
    document.body.append(dialog);
  }, fx.confirmDelay);
}
function addOrder({ side, price, quantity, kind, positionId = '' }) {
  load();
  const order = { id: 'O-' + (++fx.seq), side, price, quantity, kind, filled: 0, status: '已委托', positionId };
  fx.orders.push(order); save(); refresh(); return order;
}
fx.fill = (id, quantity) => {
  load();
  const order = fx.orders.find(item => item.id === id);
  order.filled += quantity;
  if (order.kind === '订立') {
    const id = 'P-' + (++fx.posSeq);
    fx.positions.push({ id, side: order.side, price: order.price, quantity, frozen: 0 });
    // The site links each entry order to the detail rows it opened.
    if (fx.linkPositions) order.positionId = order.positionId ? order.positionId + ',' + id : id;
  }
  else { const position = fx.positions.find(item => item.id === order.positionId); position.quantity -= quantity; position.frozen -= quantity; if (!position.quantity) fx.positions.splice(fx.positions.indexOf(position), 1); }
  order.status = order.filled === order.quantity ? '已成交' : '部分成交';
  if (order.status === '已成交') { fx.orders.splice(fx.orders.indexOf(order), 1); fx.history.unshift(order); }
  save(); refresh();
};
function openTab(name) {
  fx.tab = name;
  for (const tab of document.querySelectorAll('#tabs > div')) tab.classList.toggle('s', tab.dataset.tab === name);
  const section = document.querySelector('#account');
  if (!section) return;
  if (fx.tableDelay) {
    section.innerHTML = '<table><thead><tr>' + COLUMNS[name].map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody></tbody></table><div class="el-loading-mask"></div>';
    clearTimeout(fx.loadTimer); fx.loadTimer = setTimeout(refresh, fx.tableDelay);
  } else refresh();
}
function refresh() {
  const section = document.querySelector('#account');
  if (!section) return;
  const name = fx.tab;
  const rows = name === 'positions' ? fx.positions.map(p => ['测试商品', sideText(p.side), p.price, p.quantity, p.frozen, p.id, '<span class="spotS" data-id="' + p.id + '">转让</span>'])
    : name === 'orders' ? fx.orders.map(o => ['<label class="el-checkbox"><input type="checkbox" data-id="' + o.id + '"' + (fx.checked.has(o.id) ? ' checked' : '') + '></label>', o.id, '测试商品', sideText(o.side), o.price, o.kind, o.quantity, o.filled, o.quantity - o.filled, o.status, o.positionId])
    : historyRows().map(o => [o.id, '测试商品', sideText(o.side), o.price, o.kind, o.quantity, o.filled, o.status === '已成交' ? 0 : o.quantity - o.filled, o.status, o.positionId]);
  const pages = name === 'history' && fx.historyPageSize ? Math.max(1, Math.ceil(fx.history.length / fx.historyPageSize)) : 1;
  const pager = pages > 1 ? '<div class="el-pagination"><button class="btn-prev"' + (fx.historyPage <= 1 ? ' disabled' : '') + '>&lt;</button><ul class="el-pager"><li class="active">' + fx.historyPage + '</li></ul><button class="btn-next"' + (fx.historyPage >= pages ? ' disabled' : '') + '>&gt;</button></div>' : '';
  section.innerHTML = (name === 'orders' ? '<div class="head_l_btns" id="cancel">撤单</div><div class="head_l_btns" id="cancel-all">全撤</div>' : '')
    + '<table><thead><tr>' + COLUMNS[name].map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>'
    + (rows.length ? rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') : '<tr><td colspan="11">暂无数据</td></tr>') + '</tbody></table>' + pager;
  const prev = section.querySelector('.btn-prev'), next = section.querySelector('.btn-next');
  if (prev) prev.onclick = () => { if (fx.historyPage > 1) { fx.historyPage--; refresh(); } };
  if (next) next.onclick = () => { if (fx.historyPage < pages) { fx.historyPage++; refresh(); } };
  for (const span of section.querySelectorAll('.spotS')) span.onclick = () => transfer(span.dataset.id);
  for (const box of section.querySelectorAll('input[data-id]')) box.onchange = () => { if (box.checked) fx.checked.add(box.dataset.id); else fx.checked.delete(box.dataset.id); refresh(); };
  const cancel = section.querySelector('#cancel');
  if (cancel) { cancel.onclick = cancelSelected; section.querySelector('#cancel-all').onclick = () => { fx.cancelAll = (fx.cancelAll || 0) + 1; }; }
}
function historyRows() {
  if (!fx.historyPageSize) return fx.history;
  return fx.history.slice((fx.historyPage - 1) * fx.historyPageSize, fx.historyPage * fx.historyPageSize);
}
function cancelSelected() {
  load();
  const selected = fx.orders.filter(o => fx.checked.has(o.id));
  if (selected.length !== 1) { notice('撤单失败，选单错误'); return; }
  const dialog = H('div', { className: 'el-dialog' }, '您确定要撤单吗?<button>确认</button><button>取消</button>');
  dialog.querySelectorAll('button')[1].onclick = () => dialog.remove();
  dialog.querySelector('button').onclick = () => {
    dialog.remove(); load(); fx.cancels++;
    const order = fx.orders.find(o => o.id === selected[0].id); fx.checked.delete(order.id);
    order.status = order.filled ? '部分成交后撤单' : '已撤单';
    if (order.kind === '转让') { const p = fx.positions.find(item => item.id === order.positionId); if (p) p.frozen -= order.quantity - order.filled; }
    fx.orders.splice(fx.orders.indexOf(order), 1); fx.history.unshift(order); save(); refresh(); notice('撤单成功');
  };
  document.body.append(dialog);
}
function placeExit(id, price) {
  load(); fx.exits++; const held = fx.positions.find(item => item.id === id); held.frozen += held.quantity; save();
  const position = fx.positions.find(item => item.id === id);
  const order = addOrder({ side: position.side === 'BUY' ? 'SELL' : 'BUY', price, quantity: position.quantity, kind: '转让', positionId: id });
  fx.lastExitPrice = price;
  return order;
}
function transfer(id) {
  load();
  fx.transferClicks++;
  const position = fx.positions.find(item => item.id === id);
  // Row action that sends at once without a dialog; the order is booked late.
  if (fx.transferMode === 'direct-late') { setTimeout(() => placeExit(id, 99), 1500); return; }
  if (fx.transferMode === 'nodialog') return;
  setTimeout(() => {
    const dialog = H('div', { className: 'el-dialog' }, '<div>转让 测试商品</div><div class="inputWrap"><p>转让价格</p><div><input type="number" value="99"></div></div><div class="inputWrap"><p>转让数量</p><div><input type="number" value="' + position.quantity + '" disabled></div></div><button>确 定</button><button>取 消</button>');
    dialog.querySelectorAll('button')[1].onclick = () => dialog.remove();
    dialog.querySelector('button').onclick = () => {
      const price = Number(dialog.querySelector('input').value);
      if (fx.nativeTransferConfirm) { const answer = confirm(fx.nativeTransferConfirm); fx.confirmAnswers.push(answer); if (!answer) return; }
      dialog.remove();
      const order = placeExit(id, price);
      notice('转让成功');
      if (fx.fillMode === 'instant') fx.fill(order.id, order.quantity);
    };
    document.body.append(dialog);
    // The site rewrites the default price once after mounting.
    setTimeout(() => { if (dialog.isConnected) dialog.querySelector('input').value = '98.5'; }, 200);
    // Typing a price makes the site redraw the quantity field.
    if (fx.transferQuantityRedraw) dialog.querySelector('input').addEventListener('input', () => { dialog.querySelectorAll('input')[1].value = String(fx.transferQuantityRedraw); });
  }, 150);
}
route();
</script></body></html>`;
