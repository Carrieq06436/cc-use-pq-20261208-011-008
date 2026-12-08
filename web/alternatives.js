import {businessDay,money} from '../market/contract.js';
import {action,element,request,table,totals} from './client.js';

const issueText = {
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

export function mount(host, context) {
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
}
