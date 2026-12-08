function money(minor) {
  return '¥' + (minor / 100).toFixed(2);
}

function businessDay(day) {
  return new Intl.DateTimeFormat('zh-CN',{
    timeZone:'Asia/Shanghai', month:'long', day:'numeric',
  }).format(new Date(Date.UTC(2026, 10, 15 + day)));
}function element(tag,text='',attrs={}) {
  const item = document.createElement(tag);
  item.textContent = text;
  for (const [name,value] of Object.entries(attrs)) item.setAttribute(name,value);
  return item;
}

function action(text,handler,attrs={}) {
  const button = element('button',text,{type:'button',...attrs});
  button.addEventListener('click',handler);
  return button;
}

function labelled(label,input) {
  const wrap = element('label',label);
  wrap.append(input);
  return wrap;
}

async function request(path, {data,signal} = {}) {
  const response = await fetch(path,{
    signal,
    ...(data ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)} : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message),result,{status:response.status});
  return result;
}

function table(headings,rows) {
  const output = element('table');
  const head = element('thead');
  const fields = element('tr');
  for (const title of headings) fields.append(element('th',title,{scope:'col'}));
  head.append(fields);
  const body = element('tbody');
  for (const row of rows) {
    const record = element('tr');
    for (const value of row) record.append(value instanceof HTMLElement ? value : element('td',String(value)));
    body.append(record);
  }
  output.append(head,body);
  return output;
}

function totals(goods,freight,total) {
  const detail = element('dl','',{class:'totals'});
  for (const [title,value] of [['商品小计',goods],['发运费用',freight],['合计',total]]) {
    detail.append(element('dt',title),element('dd',money(value)));
  }
  return detail;
}const storageKey = 'harvest-cart-v1';

function restore(storage) {
  try {
    const list = JSON.parse(storage.getItem(storageKey));
    if (!Array.isArray(list)) return [];
    return list.filter(row => row && typeof row.name === 'string' && typeof row.unit === 'string' &&
      typeof row.sku === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(row.sku) &&
      Number.isInteger(row.quantity) && row.quantity >= 1 && row.quantity <= 300).slice(0,12);
  } catch {
    return [];
  }
}

function createCart(storage) {
  let rows = new Map(restore(storage).map(row => [row.sku,row]));
  const listeners = new Set();
  function write(next) {
    rows = next;
    const result = [...next.values()];
    try {
      storage.setItem(storageKey,JSON.stringify(result));
    } catch {
      // The open tab can still edit the cart when storage is unavailable.
    }
    for (const listener of listeners) listener(result.length);
  }
  return {
    selection() {
      return structuredClone([...rows.values()]);
    },
    count() {
      return rows.size;
    },
    quantity(sku) {
      return rows.get(sku)?.quantity ?? 0;
    },
    add(item) {
      if (rows.size === 12 && !rows.has(item.sku)) return false;
      const {sku,name,unit,min} = item;
      const quantity = Math.min(300,rows.has(sku) ? rows.get(sku).quantity+1 : min);
      write(new Map(rows).set(sku,{sku,name,unit,quantity}));
      return true;
    },
    set(sku,quantity) {
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 300 || !rows.has(sku)) return false;
      const next = new Map(rows);
      if (quantity === 0) next.delete(sku);
      else next.set(sku,{...next.get(sku),quantity});
      write(next);
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}function sessionStore() {
  try {
    return sessionStorage;
  } catch {
    return {getItem:() => null,setItem:() => {}};
  }
}

const cart = createCart(sessionStore());
const list = document.querySelector('#products');
const status = document.querySelector('#status');
const panel = document.querySelector('#panel');
const cartCount = document.querySelector('#count');
const cartOpen = document.querySelector('#cart-open');
const form = document.querySelector('#search-form');
let controller;
let panelVersion = 0;
let release = () => {};

function handleAdd(product) {
  const accepted = cart.add(product);
  status.textContent = accepted ? product.name+'已加入采购单' : '采购单最多选择十二种展品';
}

function render(records) {
  const cards = document.createDocumentFragment();
  for (const product of records) {
    const currency = money(product.price) + ' / ' + product.unit;
    const card = element('article','',{'data-sku':product.sku});
    const grade = element('p',product.band==='chilled' ? '冷藏' : '常温',{class:'band'});
    const detail = action('查看批次',event => openPanel('detail',event.currentTarget,product),{'data-detail':product.sku});
    const add = action('加入采购单',() => handleAdd(product),{'data-add':product.sku});
    add.setAttribute('aria-label','加入采购单：'+product.name);
    const controls = element('div','',{class:'row'});
    controls.append(detail,add);
    card.append(grade,element('h2',product.name),element('p',currency,{class:'price'}),controls);
    cards.append(card);
  }
  list.replaceChildren(cards);
  list.dataset.total = records.length;
  status.textContent = records.length ? '找到 '+records.length+' 件展品' : '未找到符合条件的展品';
}

async function browse() {
  controller?.abort();
  const current = controller = new AbortController();
  const args = new URLSearchParams({
    q:document.querySelector('#keyword').value,
    group:document.querySelector('#group').value,
  });
  status.textContent = '正在查询展品';
  try {
    const found = await request('/api/catalog?'+args,{signal:current.signal});
    if (controller !== current) return;
    render(found.records);
    if (document.body.dataset.ready !== 'true') {
      document.body.dataset.ready = 'true';
      performance.mark('list-ready');
    }
  } catch (error) {
    if (error.name === 'AbortError') return;
    status.textContent = error.message;
    if (!document.body.dataset.ready) document.body.dataset.ready = 'error';
  }
}

function closePanel(origin) {
  panelVersion++;
  release();
  release = () => {};
  panel.hidden = true;
  panel.replaceChildren();
  delete panel.dataset.view;
  if (origin?.isConnected) origin.focus();
  else if (origin) cartOpen.focus();
}

async function openPanel(view,origin,product) {
  closePanel();
  const version = panelVersion;
  const close = action('关闭',() => closePanel(origin),{id:'close-panel'});
  const content = element('div');
  content.replaceChildren(element('p','正在加载',{role:'status'}));
  panel.replaceChildren(close,content);
  panel.hidden = false;
  panel.dataset.view = 'loading';
  close.focus();
  performance.mark(view+'-start');
  try {
    const feature = view === 'detail' ? await Promise.resolve().then(function(){return batches}) : await Promise.resolve().then(function(){return purchase});
    if (version !== panelVersion) return;
    release = feature.mount(content,cart,product,() => handleAdd(product));
    panel.dataset.view = view;
    performance.mark(view+'-ready');
  } catch (error) {
    if (version === panelVersion) {
      content.replaceChildren(element('p',error.message,{role:'alert'}));
      panel.dataset.view = 'error';
    }
  }
}

form.addEventListener('submit',event => {
  event.preventDefault();
  void browse();
});
cartOpen.addEventListener('click',() => openPanel('purchase',cartOpen));
panel.addEventListener('keydown',event => {
  if (event.key === 'Escape') panel.querySelector('#close-panel')?.click();
});
cartCount.textContent = cart.count();
cart.subscribe(count => {cartCount.textContent = count;});
void browse();function mount$2(host,cart,product,add) {
  const controller = new AbortController();
  const heading = element('h2',product.name);
  const status = element('p','正在读取批次',{role:'status'});
  const detail = element('div','',{id:'batch-detail'});
  const button = action('加入采购单',add,{class:'primary'});
  const current = element('p','',{id:'batch-selection'});
  const update = () => {current.textContent = '采购单已选 '+cart.quantity(product.sku)+' '+product.unit;};
  const unsubscribe = cart.subscribe(update);
  update();
  host.replaceChildren(heading,status,detail,button,current);
  request('/api/product/'+product.sku,{signal:controller.signal}).then(result => {
    status.textContent = '';
    detail.append(element('p',result.description),
      element('p','起订 '+result.min+' '+result.unit+'，到货后至少保留 '+result.life+' 天售卖期。'),
      table(['批次','可发货','到期','账面余量'],result.lots.map(lot => [
        lot.id,businessDay(lot.ready),businessDay(lot.expiry),lot.quantity+' '+result.unit,
      ])));
    detail.dataset.ready = 'true';
    performance.mark('batch-data-ready');
  }).catch(error => {
    if (error.name !== 'AbortError') status.textContent = error.message;
  });
  return () => {
    unsubscribe();
    controller.abort();
  };
}var batches=/*#__PURE__*/Object.freeze({__proto__:null,mount:mount$2});const recoveryKey = 'harvest-receipt-v1';

const issues = {
  MINIMUM:'未到起订数量',DAY_UNAVAILABLE:'所选日无法到货',
  BAND_UNAVAILABLE:'线路无法承运该温层',UNAVAILABLE:'符合发运日及保质期的库存不足',
};

function shipment(item) {
  return [
    item.band === 'chilled' ? '冷藏' : '常温',businessDay(item.dispatch),
    businessDay(item.arrival),item.units,money(item.charge),
  ];
}

function displayQuote(quote,onSubstitute) {
  const container = element('div','',{id:'quote-result','data-feasible':quote.ready});
  const rows = quote.lines.map(row => {
    let detail;
    if (row.issue) {
      const amount = row.available !== undefined ? ' · 可用 '+row.available+' '+row.unit : '';
      const wrap = element('span');
      wrap.append(document.createTextNode(issues[row.issue]+amount));
      if (row.issue === 'UNAVAILABLE' && typeof onSubstitute === 'function') {
        wrap.append(action('办理替代',() => onSubstitute(row.sku),{
          'data-substitute':row.sku,
          'aria-label':'为缺货行 '+row.name+' 办理替代',
        }));
      }
      detail = wrap;
    } else {
      detail = row.lots.map(lot => lot.id+' × '+lot.quantity+'（'+businessDay(lot.expiry)+'到期）').join('，');
    }
    return [row.name,row.quantity+' '+row.unit,detail,row.issue ? '不可报' : money(row.value)];
  });
  container.append(element('h3',quote.ready ? '报价明细' : '部分商品暂无法承诺'),
    table(['展品','采购量','批次或原因','商品金额'],rows),
    table(['温层','发货','到货','数量','运费'],quote.consignments.map(shipment)),
    totals(quote.subtotal,quote.freight,quote.total));
  return container;
}

function displayReceipt(receipt) {
  const section = element('section','',{id:'receipt','data-number':receipt.number});
  section.append(element('h3','已确认 · '+receipt.number),
    element('p',receipt.destination+' · '+businessDay(receipt.day)),
    element('p','确认编号 '+receipt.requestId,{id:'receipt-key'}));
  if (receipt.substitution) {
    const substitution = receipt.substitution;
    const banner = element('section','',{
      id:'substitution-receipt','data-relation':substitution.relationId,class:'sub-receipt-banner',
      'aria-label':'买手同意的替代',
    });
    banner.append(element('h4','买手同意的替代'));
    banner.append(element('p',
      '原选 '+substitution.original.name+'（'+substitution.original.sku+'）×'+
      substitution.original.quantity+' '+substitution.original.unit+'，经买手确认替换为 '+
      substitution.replacement.name+'（'+substitution.replacement.sku+'）×'+
      substitution.replacement.quantity+' '+substitution.replacement.unit+'。'));
    banner.append(element('p','替代关系：'+substitution.relationLabel+'（'+substitution.relationId+'）',
      {class:'sub-relation-line'}));
    section.append(banner);
  }
  const receiptRows = receipt.lines.map(row => {
    const nameCell = element('td');
    nameCell.append(element('strong',row.name));
    if (receipt.substitution?.replacement.sku === row.sku) {
      nameCell.append(element('span','买手同意替代',{class:'sub-badge'}));
    }
    return [nameCell,row.quantity+' '+row.unit,row.lots.map(lot => lot.id+' × '+lot.quantity).join('，')];
  });
  section.append(table(['展品','数量','确认批次'],receiptRows),
    totals(receipt.subtotal,receipt.freight,receipt.total),
    element('a','下载供货确认清单',{
      href:'/api/packing/'+encodeURIComponent(receipt.requestId),id:'packing-download',download:'',
    }));
  return section;
}

function mount$1(host, cart) {
  const destination = element('select','',{id:'destination',required:''});
  const day = element('select','',{id:'delivery-day'});
  for (let i=0;i<=6;i++) day.append(element('option',businessDay(i),{value:i}));
  const selection = element('div','',{id:'cart-lines'});
  const status = element('p','正在准备配送选项',{id:'quote-status',role:'status'});
  const result = element('div');
  const place = action('确认承诺',confirm,{id:'confirm',class:'primary'});
  const quote = action('核算报价',refresh,{id:'quote',class:'primary'});
  const restore = element('input','',{id:'order-key',placeholder:'确认编号',maxlength:48});
  try {
    restore.value = sessionStorage.getItem(recoveryKey) ?? '';
  } catch {
    restore.value = '';
  }
  const recover = action('找回单据',lookup,{id:'recover'});
  const controller = new AbortController();
  let dirty = 0;
  let loaded = false;
  let running = false;
  let active = null;
  let disposed = false;
  let recoveryId = 0;
  let subDispose = null;
  let subBox = null;

  function closeSubstitution() {
    subDispose?.();
    subDispose = null;
    subBox?.remove();
    subBox = null;
  }

  async function openSubstitution(quote,lineSku) {
    closeSubstitution();
    const box = element('section','',{id:'substitution','aria-label':'缺货行替代办理'});
    result.after(box);
    subBox = box;
    box.replaceChildren(element('p','正在加载替代办理',{role:'status'}));
    try {
      // 替代模块与候选数据都在买手查看缺货行时才按需加载。
      const feature = await Promise.resolve().then(function(){return alternatives});
      if (disposed || subBox !== box) return;
      const destinationLabel = destination.selectedOptions[0]?.textContent ?? destination.value;
      subDispose = feature.mount(box,{
        pickup:currentInput(),
        lineSku,
        destinationLabel,
        onCancel:() => closeSubstitution(),
        onAccepted:receipt => {
          closeSubstitution();
          active = null;
          restore.value = receipt.requestId;
          try { sessionStorage.setItem(recoveryKey,receipt.requestId); } catch { /* 单号仍可见 */ }
          result.replaceChildren(displayReceipt(receipt));
          status.textContent = '已取得库存承诺；买手同意的替代已在单据与清单中标明';
          controls();
        },
      });
      box.dataset.view = 'substitution';
    } catch (error) {
      if (subBox === box) box.replaceChildren(element('p',error.message,{role:'alert'}));
    }
  }

  function controls() {
    if (disposed) return;
    place.disabled = running || !active;
    quote.disabled = running || !loaded || cart.count() === 0;
    destination.disabled = !loaded || running;
    day.disabled = running;
    for (const control of selection.querySelectorAll('input,button')) control.disabled = running;
  }

  function change() {
    dirty++;
    active = null;
    result.replaceChildren();
    if (loaded) status.textContent = '请按当前采购条件重新核算';
    controls();
  }

  function render() {
    const rows = cart.selection();
    const items = rows.map(row => {
      const quantity = element('input','',{type:'number',value:row.quantity,min:1,max:300,
        'aria-label':row.name+'采购量','data-quantity':row.sku});
      quantity.addEventListener('change',() => {
        if (!cart.set(row.sku,quantity.valueAsNumber)) quantity.value = row.quantity;
      });
      const count = element('td');
      count.append(quantity);
      const remove = element('td');
      remove.append(action('移除',() => cart.set(row.sku,0),{'aria-label':'移除'+row.name}));
      return [row.name,row.unit,count,remove];
    });
    selection.replaceChildren(items.length ? table(['展品','单位','采购量','操作'],items) :
      element('p','请先将展品加入采购单。'));
    controls();
  }

  function currentInput() {
    const lines = cart.selection().map(({sku,quantity}) => ({sku,quantity}));
    return {destination:destination.value,day:Number(day.value),lines};
  }

  async function refresh() {
    if (!loaded || running || !cart.count()) return;
    const token = ++dirty;
    active = null;
    running = true;
    controls();
    status.textContent = '正在核算';
    performance.mark('quote-submit');
    try {
      const version = await request('/api/quote',{data:currentInput(),signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayQuote(version,(sku) => void openSubstitution(version,sku)));
      if (version.ready) {
        active = {requestId:'req-'+crypto.randomUUID(),pickup:version.pickup,proof:version.proof};
      }
      status.textContent = version.ready ? '可提交本次承诺' : '请调整采购量或配送条件';
      performance.mark('quote-result');
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      running = false;
      controls();
    }
  }

  async function confirm() {
    if (!active || running) return;
    const pending = active;
    const token = ++dirty;
    running = true;
    controls();
    status.textContent = '正在确认库存承诺';
    performance.mark('confirm-submit');
    restore.value = pending.requestId;
    try {
      sessionStorage.setItem(recoveryKey,pending.requestId);
    } catch {
      // The visible receipt key remains available if storage is restricted.
    }
    try {
      const completed = await request('/api/orders',{data:pending,signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayReceipt(completed));
      active = null;
      status.textContent = completed.repeated ? '已找回原确认单据' : '已取得库存承诺';
      performance.mark('purchase-result');
    } catch (error) {
      if (disposed || token !== dirty) return;
      status.textContent = error.message;
      if (error.code === 'QUOTE_CHANGED') {
        active = null;
        result.replaceChildren(displayQuote(error.detail,(sku) => void openSubstitution(error.detail,sku)));
        status.textContent = '报价已变化，请核算后再次确认';
      }
    } finally {
      running = false;
      controls();
    }
  }

  async function lookup() {
    if (!restore.value) {
      status.textContent = '请填写确认编号';
      return;
    }
    const token = ++recoveryId;
    const version = dirty;
    try {
      const receipt = await request('/api/order/'+encodeURIComponent(restore.value.trim()),
        {signal:controller.signal});
      if (disposed || token !== recoveryId || version !== dirty) return;
      result.replaceChildren(displayReceipt(receipt));
      active = null;
      status.textContent = '已找回原确认单据';
      controls();
    } catch (error) {
      if (!disposed && token === recoveryId && version === dirty) status.textContent = error.message;
    }
  }

  const unsubscribe = cart.subscribe(() => {change(); render();});
  destination.addEventListener('change',change);
  day.addEventListener('change',change);
  host.replaceChildren(element('h2','采购单'),selection,
    labelled('配送地',destination),labelled('到货日',day),quote,place,status,result,
    element('h3','查询已确认单据'),labelled('确认编号',restore),recover);
  render();
  request('/api/delivery',{signal:controller.signal}).then(({destinations}) => {
    for (const item of destinations) destination.append(element('option',item.label,{value:item.id}));
    loaded = true;
    if (status.textContent === '正在准备配送选项') {
      status.textContent = '请选择配送条件并核算';
    }
    controls();
  }).catch(error => {
    if (!disposed) status.textContent = error.message;
  });
  return () => {
    disposed = true;
    closeSubstitution();
    controller.abort();
    unsubscribe();
  };
}var purchase=/*#__PURE__*/Object.freeze({__proto__:null,mount:mount$1});const issueText = {
  MINIMUM:'未到起订数量',
  DAY_UNAVAILABLE:'所选日无法到货',
  BAND_UNAVAILABLE:'线路无法承运该温层',
  UNAVAILABLE:'符合原到货日及售卖期的库存不足',
};

function mark(name) {
  try { performance.mark(name); } catch { /* 计时标记仅用于验收报告 */ }
}

function assessmentText(assessment,unit) {
  if (assessment.issue) {
    const parts = [issueText[assessment.issue] ?? assessment.issue];
    if (assessment.available !== undefined) parts.push('当前可配 '+assessment.available+' '+unit);
    if (assessment.excluded) {
      const e = assessment.excluded;
      parts.push('未到可发货日 '+e.notReady, '售卖期不足 '+e.shelfLife, '已耗尽批次 '+e.depleted);
    }
    return parts.join(' · ');
  }
  const batches = assessment.lots.map(lot => lot.id+' × '+lot.quantity+'（'+businessDay(lot.expiry)+'到期）').join('，');
  return '按原到货日 '+businessDay(assessment.arrival)+' 可发，承诺批次：'+batches;
}

function deltaText(delta) {
  if (delta === 0) return '与原单金额相同';
  return '较原单 '+(delta > 0 ? '+' : '-')+money(Math.abs(delta));
}

function mount(host, context) {
  const controller = new AbortController();
  let disposed = false;
  let altSeq = 0;
  let acceptSeq = 0;
  let data = null;
  let choice = null; // {candidateSku, relationId}
  let busy = false;
  let stale = false;

  const heading = element('h2','缺货行替代办理');
  const back = action('返回原报价',() => context.onCancel(),{id:'sub-back'});
  const status = element('p','正在加载明确登记的替代关系',{id:'sub-status',role:'status'});
  const originBox = element('div','',{id:'sub-origin-box'});
  const candidatesBox = element('div','',{id:'sub-candidates'});
  const recheck = element('div','',{id:'sub-recheck',role:'alert',hidden:'hidden'});
  const choiceSummary = element('p','尚未选择候选',{id:'sub-choice-summary'});
  const compare = element('div','',{id:'sub-compare'});
  const reload = action('重新核对候选',() => void load(),{id:'sub-reload'});
  const reject = action('拒绝替代，回到原选择',() => context.onCancel(),{id:'sub-reject'});
  const accept = action('接受替代并确认订单',() => void acceptDecision(),{id:'sub-accept',class:'primary',disabled:''});
  const bar = element('div','',{class:'sub-bar'});
  bar.append(choiceSummary,compare,element('div','',{class:'row'}),reload,reject,accept);
  host.replaceChildren(heading,back,status,originBox,candidatesBox,recheck,bar);

  function controls() {
    if (disposed) return;
    accept.disabled = busy || stale || !choice || !chosenProjection()?.ready;
    reload.disabled = busy;
    reject.disabled = busy;
    back.disabled = busy;
  }

  function chosenCandidate() {
    return choice ? data?.candidates.find(candidate => candidate.product.sku === choice.candidateSku) ?? null : null;
  }

  function chosenProjection() {
    return chosenCandidate()?.projection ?? null;
  }

  function renderOrigin(payload) {
    const origin = payload.origin;
    const card = element('article','',{class:'sub-origin','data-origin':origin.sku});
    const head = element('div','',{class:'sub-card-head'});
    head.append(element('h3','原货 · '+origin.name),
      element('p',origin.sku+' · '+(origin.band === 'chilled' ? '冷藏' : '常温')+' · '+
        money(origin.price)+' / '+origin.unit+' · 原采购 '+origin.quantity+' '+origin.unit));
    const state = element('p',assessmentText(origin,origin.unit),{class:'sub-assessment','data-assessment':''});
    state.dataset.issue = origin.issue ?? '';
    card.append(head,state,
      element('p','原选择整单（含仍可供应的其他行，按目录价与线路计）：',{class:'sub-plan-label'}),
      totals(payload.originPlan.subtotal,payload.originPlan.freight,payload.originPlan.total));
    originBox.replaceChildren(card);
  }

  function renderCandidates(payload) {
    const cards = payload.candidates.map(candidate => {
      const {product,relation,assessment,projection} = candidate;
      const card = element('article','',{
        class:'sub-candidate','data-candidate':product.sku,
        'data-feasible':String(!assessment.issue),
      });
      const title = element('h3',product.name);
      const meta = element('p',product.sku+' · '+(product.band === 'chilled' ? '冷藏' : '常温')+
        ' · '+money(product.price)+' / '+product.unit+' · 起订 '+product.min+' '+product.unit+
        ' · 至少保留 '+product.life+' 天售卖期',{class:'sub-meta'});
      const relationTag = element('p','替代关系：'+relation.label+'（'+relation.id+'）',{class:'sub-relation'});
      relationTag.append(element('span',relation.note,{class:'sub-relation-note'}));
      const assessmentNode = element('p',assessmentText(assessment,product.unit),
        {class:'sub-assessment','data-assessment':''});
      assessmentNode.dataset.issue = assessment.issue ?? '';
      const radio = element('input','',{
        type:'radio',name:'sub-choice',value:product.sku,'data-choice':product.sku,
        'aria-label':'选择候选 '+product.name,
      });
      radio.checked = choice?.candidateSku === product.sku;
      radio.addEventListener('change',() => {
        if (!radio.checked) return;
        choice = {candidateSku:product.sku,relationId:relation.id};
        stale = false;
        mark('sub-choice');
        renderComparison();
        controls();
      });
      const radioLabel = element('label','',{class:'sub-choice-label'});
      radioLabel.append(radio,document.createTextNode('选择此备选'));
      const body = element('div');
      body.append(title,meta,relationTag,assessmentNode,radioLabel);
      if (projection) {
        const projectionBox = element('div','',{class:'sub-projection'});
        projectionBox.append(element('p',projection.ready ? '替换后整单报价（当前库存）' : '替换后整单暂不能承诺',
          {class:'sub-plan-label'}));
        projectionBox.append(totals(projection.subtotal,projection.freight,projection.total));
        projectionBox.dataset.projectionTotal = String(projection.total);
        if (!projection.ready) {
          const blocked = projection.lines.filter(line => line.issue)
            .map(line => line.name+'：'+(issueText[line.issue] ?? line.issue))
            .join('；');
          projectionBox.append(element('p',blocked || '存在无法承诺的行',{class:'sub-blocked',role:'status'}));
        }
        body.append(projectionBox);
      }
      card.append(body);
      return card;
    });
    candidatesBox.replaceChildren(...cards);
  }

  function renderComparison() {
    const candidate = chosenCandidate();
    compare.replaceChildren();
    if (!candidate) {
      choiceSummary.textContent = '尚未选择候选';
      return;
    }
    const projection = candidate.projection;
    choiceSummary.textContent = '已明确选择：'+candidate.product.name+'（关系 '+candidate.relation.label+'）';
    const delta = projection.total - data.originPlan.total;
    const line = element('p','',{class:'sub-delta'});
    line.append(document.createTextNode('原单合计 '+money(data.originPlan.total)+' → 替代后合计 '+
      money(projection.total)+'　'));
    const deltaTag = element('strong',deltaText(delta),{'data-delta':'',class:delta > 0 ? 'delta-up' : 'delta-down'});
    line.append(deltaTag);
    compare.append(line);
  }

  function showRecheck(quote,message) {
    stale = true;
    const candidate = chosenCandidate();
    const line = quote?.lines?.find(row => row.sku === choice?.candidateSku);
    const details = line
      ? assessmentText(line,candidate?.product.unit ?? line.unit)
      : (message ?? '报价已变化');
    recheck.hidden = false;
    recheck.replaceChildren(
      element('strong','需要重核：已保留你选择的「'+(candidate?.product.name ?? choice?.candidateSku ?? '候选')+'」，未自动改选其他品种。'),
      element('p',message ?? '接受前库存或批次发生变化，请核对下面的最新情况后重新加载候选。'),
      element('p',details,{id:'sub-recheck-detail'}),
    );
    status.textContent = '所选备选在接受前发生变化，请重新核对';
    controls();
    recheck.scrollIntoView({block:'nearest'});
  }

  async function load() {
    if (busy) return;
    const seq = ++altSeq;
    busy = true;
    controls();
    status.textContent = altSeq === 1 ? '正在读取与原到货日、售卖期匹配的备选' : '正在按最新库存重新核对候选';
    mark('sub-alt-'+seq+'-start');
    try {
      const payload = await request('/api/alternatives',{
        data:{pickup:context.pickup,lineSku:context.lineSku},signal:controller.signal,
      });
      if (disposed) return;
      mark('sub-alt-'+seq+'-ready');
      data = payload;
      stale = false;
      recheck.hidden = true;
      renderOrigin(payload);
      renderCandidates(payload);
      renderComparison();
      host.dataset.ready = 'true';
      host.dataset.reloadCount = String(seq);
      status.textContent = '候选仅来自已登记的替代关系；请比较原货、候选与整单变化后自行决定';
    } catch (error) {
      if (error.name === 'AbortError' || disposed) return;
      status.textContent = error.message;
    } finally {
      busy = false;
      controls();
    }
  }

  async function acceptDecision() {
    const candidate = chosenCandidate();
    if (!candidate || busy || stale) return;
    const projection = candidate.projection;
    if (!projection?.ready || !projection.proof) {
      showRecheck(projection,'所选候选当前已无法按原条件承诺，请重新核对候选。');
      return;
    }
    const quantity = context.pickup.lines.find(line => line.sku === context.lineSku)?.quantity ?? candidate.requested;
    const attempt = ++acceptSeq;
    busy = true;
    controls();
    status.textContent = '正在提交买手同意的替代确认';
    mark('sub-accept-'+attempt+'-start');
    const requestId = 'req-'+crypto.randomUUID();
    try {
      try { sessionStorage.setItem('harvest-receipt-v1',requestId); } catch { /* 单据号仍会显示 */ }
      const receipt = await request('/api/orders',{
        signal:controller.signal,
        data:{
          requestId,
          proof:projection.proof,
          pickup:projection.pickup,
          substitution:{
            lineSku:context.lineSku,
            candidateSku:candidate.product.sku,
            relationId:candidate.relation.id,
            quantity,
            originPickup:context.pickup,
          },
        },
      });
      mark('sub-confirm-'+attempt+'-result');
      if (disposed) return;
      context.onAccepted(receipt);
    } catch (error) {
      mark('sub-confirm-'+attempt+'-error');
      if (error.name === 'AbortError' || disposed) return;
      if (error.code === 'QUOTE_CHANGED' && error.detail) {
        showRecheck(error.detail,error.message);
      } else {
        status.textContent = error.message;
      }
    } finally {
      busy = false;
      controls();
    }
  }

  void load();
  return () => {
    disposed = true;
    controller.abort();
  };
}var alternatives=/*#__PURE__*/Object.freeze({__proto__:null,mount:mount});