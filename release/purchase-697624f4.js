import {e as element,b as businessDay,a as action,l as labelled,r as request,t as table,m as money,c as totals}from'./storefront-cb134acf.js';const recoveryKey = 'harvest-receipt-v1';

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

function mount(host, cart) {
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
      const feature = await import('./alternatives-c194eb3e.js');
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
}export{mount};