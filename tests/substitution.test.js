import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {catalogueWithExtra} from '../market/catalog.js';
import {openLedger} from '../market/ledger.js';
import {relationsFor,getRelation,substitutionRelations} from '../market/relations.js';
import {dispatchSheet} from '../market/manifest.js';
import {build} from '../ops/build.js';
import {startMarket} from '../market/http.js';

const BASE = {destination:'hangzhou',day:2,
  lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:4}]};
const swapPickup = candidate => ({destination:BASE.destination,day:BASE.day,
  lines:BASE.lines.map(line => line.sku === 'corn' ? {sku:candidate,quantity:6} : {...line})});

async function freshLedger() {
  return openLedger(catalogueWithExtra(0));
}

function command(store,requestId,pickup) {
  return {requestId,pickup,proof:store.price(pickup).proof};
}

function substitutionCommand(requestId,candidate,relationId,proof,pickup,originPickup=BASE) {
  return {
    requestId,proof,pickup,
    substitution:{lineSku:'corn',candidateSku:candidate,relationId,quantity:6,originPickup},
  };
}

test('替代关系是显式登记的有向边，且两端商品都在目录中',() => {
  const catalog = catalogueWithExtra(0);
  assert.deepEqual(relationsFor('corn').map(relation => relation.id),
    ['rel-corn-white','rel-corn-buckwheat']);
  assert.equal(relationsFor('oat').length,0);
  for (const relation of substitutionRelations) {
    assert.ok(getRelation(relation.id));
    catalog.get(relation.from);
    catalog.get(relation.to);
    assert.notEqual(relation.from,relation.to);
    assert.match(relation.label,/替代|玉米|杂粮/);
  }
  assert.equal(getRelation('rel-missing'),null);
});

test('备选按原到货日与售卖期评估，返回原单基线和整单投影但不含完整目录',async () => {
  const store = await freshLedger();
  // 另一位买手先拿走原报价承诺的 corn-late × 6（批次余量 8 → 2）。
  const rival = await store.confirm(command(store,'rival-corn',
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]}));
  assert.equal(rival.number,'order-1');
  assert.equal(rival.lines[0].lots[0].id,'corn-late');

  const payload = store.alternatives({pickup:BASE,lineSku:'corn'});
  assert.equal(payload.origin.issue,'UNAVAILABLE');
  assert.equal(payload.origin.available,2);
  assert.deepEqual(payload.origin.excluded,{notReady:0,shelfLife:6,depleted:0});
  assert.equal(payload.originPlan.total,27500);
  assert.equal(payload.originPlan.freight,4100);
  assert.deepEqual(payload.candidates.map(item => item.product.sku),['white-corn','buckwheat']);

  const white = payload.candidates[0];
  assert.equal(white.relation.id,'rel-corn-white');
  assert.equal(white.assessment.issue,undefined);
  assert.deepEqual(white.assessment.lots.map(lot => [lot.id,lot.quantity]),[['white-early',6]]);
  assert.equal(white.projection.ready,true);
  assert.equal(white.projection.subtotal,25800);
  assert.equal(white.projection.freight,4100);
  assert.equal(white.projection.total,29900);
  assert.ok(white.projection.proof);

  const buckwheat = payload.candidates[1];
  assert.equal(buckwheat.relation.kind,'cross-band');
  assert.deepEqual(buckwheat.assessment.lots.map(lot => [lot.id,lot.quantity]),[['buckwheat-new',6]]);
  assert.equal(buckwheat.projection.freight,2050);
  assert.equal(buckwheat.projection.total,23350);
  // 正常报价载荷不夹带备选目录或关系。
  const normalQuote = store.price(BASE);
  assert.ok(!('candidates' in normalQuote));
  assert.ok(!('relations' in normalQuote));
  // 没有登记关系的行返回空候选，而不是按分类自动拼凑。
  const oatAlternatives = store.alternatives({pickup:BASE,lineSku:'oat'});
  assert.deepEqual(oatAlternatives.candidates,[]);
});

test('接受显式替代后单据与回执标明买手同意的替代，原行记录完整保留',async () => {
  const store = await freshLedger();
  await store.confirm(command(store,'rival-corn',
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]}));
  const payload = store.alternatives({pickup:BASE,lineSku:'corn'});
  const white = payload.candidates[0];
  const pickup = white.projection.pickup;
  const accepted = await store.confirm(
    substitutionCommand('sub-accepted','white-corn','rel-corn-white',white.projection.proof,pickup));
  assert.equal(accepted.repeated,false);
  assert.equal(accepted.number,'order-2');
  assert.equal(accepted.total,29900);
  assert.deepEqual(accepted.lines.map(row => row.sku),['oat','white-corn']);
  assert.deepEqual(accepted.lines.find(row => row.sku==='white-corn').lots,
    [{id:'white-early',quantity:6,expiry:6}]);
  assert.deepEqual(accepted.substitution,{
    relationId:'rel-corn-white',
    relationLabel:'同品类鲜食玉米',
    relationKind:'same-fresh',
    relationNote:accepted.substitution.relationNote,
    original:{sku:'corn',name:'真空甜糯玉米',unit:'盒',band:'chilled',price:2600,quantity:6},
    replacement:{sku:'white-corn',name:'鲜食白糯玉米',unit:'盒',band:'chilled',price:3000,quantity:6},
    originPickup:{destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:4}]},
  });
  const recovered = store.lookup('sub-accepted');
  assert.deepEqual(recovered.substitution,accepted.substitution);
  const csv = dispatchSheet(recovered);
  assert.match(csv,/买手同意的替代/);
  assert.match(csv,/rel-corn-white/);
  assert.match(csv,/真空甜糯玉米/);
  assert.match(csv,/鲜食白糯玉米/);
  assert.match(csv,/white-early/);
  // 相同确认重试返回同一替代单据。
  const retry = await store.confirm(
    substitutionCommand('sub-accepted','white-corn','rel-corn-white',white.projection.proof,pickup));
  assert.equal(retry.repeated,true);
  assert.equal(retry.number,'order-2');
});

test('接受前候选被别人订走：409 保留同一选择并给出新批次，绝不自动改选',async () => {
  const store = await freshLedger();
  await store.confirm(command(store,'rival-corn',
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]}));
  const payload = store.alternatives({pickup:BASE,lineSku:'corn'});
  const white = payload.candidates[0];
  const stalePickup = white.projection.pickup;
  const staleProof = white.projection.proof;

  // 另一位买手在候选请求之后、接受之前订走 white-early × 6。
  const rivalWhite = await store.confirm(command(store,'rival-white',
    {destination:'hangzhou',day:2,lines:[{sku:'white-corn',quantity:6}]}));
  assert.equal(rivalWhite.number,'order-2');
  assert.equal(rivalWhite.lines[0].lots[0].id,'white-early');

  await assert.rejects(store.confirm(
    substitutionCommand('sub-race','white-corn','rel-corn-white',staleProof,stalePickup)),
    error => {
      assert.equal(error.status,409);
      assert.equal(error.code,'QUOTE_CHANGED');
      assert.equal(error.detail.ready,true);
      const candidateLine = error.detail.lines.find(row => row.sku==='white-corn');
      assert.equal(candidateLine.lots[0].id,'white-late');
      assert.ok(error.detail.proof !== staleProof);
      return true;
    });
  // 失败的替代确认没有建档，也没有悄悄换成荞麦面。
  assert.throws(() => store.lookup('sub-race'),{code:'ORDER_MISSING'});
  assert.equal(store.state().orders,2);

  // 买手重新核对同一候选：响应给出 white-late 新批次与新指纹，选择仍是白糯玉米。
  const rechecked = store.alternatives({pickup:BASE,lineSku:'corn'});
  const reWhite = rechecked.candidates[0];
  assert.deepEqual(reWhite.assessment.lots.map(lot => lot.id),['white-late']);
  assert.notEqual(reWhite.projection.proof,staleProof);
  const recovered = await store.confirm(substitutionCommand('sub-race','white-corn',
    'rel-corn-white',reWhite.projection.proof,reWhite.projection.pickup));
  assert.equal(recovered.number,'order-3');
  assert.equal(recovered.substitution.replacement.sku,'white-corn');
  assert.deepEqual(recovered.lines.find(row => row.sku==='white-corn').lots,
    [{id:'white-late',quantity:6,expiry:12}]);
  const csv = dispatchSheet(store.lookup('sub-race'));
  assert.match(csv,/white-late/);
  assert.doesNotMatch(csv,/white-early/);
  assert.match(csv,/买手同意替代：由 真空甜糯玉米（corn）换为 鲜食白糯玉米（white-corn）/);
});

test('替代命令的结构与关系校验拒绝越界改写',async () => {
  const store = await freshLedger();
  await store.confirm(command(store,'rival-corn',
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]}));
  const validPickup = swapPickup('white-corn');
  const validProof = store.price(validPickup).proof;

  const badRelation = substitutionCommand('bad-relation','white-corn','rel-made-up',validProof,validPickup);
  await assert.rejects(async () => store.confirm(badRelation),error => {
    assert.equal(error.status,400);
    assert.equal(error.code,'SUBSTITUTION_RELATION');
    return true;
  });

  const wrongOrigin = substitutionCommand('wrong-origin','white-corn','rel-corn-white',validProof,validPickup,
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:3},{sku:'oat',quantity:4}]});
  await assert.rejects(async () => store.confirm(wrongOrigin),{code:'INVALID_INPUT'});

  const changedOther = substitutionCommand('changed-other','white-corn','rel-corn-white',validProof,validPickup,
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:9}]});
  await assert.rejects(async () => store.confirm(changedOther),{code:'INVALID_INPUT'});

  const cornStillThere = {requestId:'corn-there',proof:validProof,
    pickup:{destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:4},
      {sku:'white-corn',quantity:6}]},
    substitution:{lineSku:'corn',candidateSku:'white-corn',relationId:'rel-corn-white',quantity:6,originPickup:BASE}};
  await assert.rejects(async () => store.confirm(cornStillThere),{code:'INVALID_INPUT'});

  const extraField = substitutionCommand('extra','white-corn','rel-corn-white',validProof,validPickup);
  extraField.substitution.surprise = true;
  await assert.rejects(async () => store.confirm(extraField),{code:'INVALID_INPUT'});
  assert.deepEqual(store.state(),{orders:1});
});

async function httpProject(t) {
  const root = await mkdtemp(join(tmpdir(),'harvest-sub-http-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  await build(root);
  const server = await startMarket(root,{});
  t.after(() => server.close());
  return {server};
}

function post(server,path,data) {
  return fetch(server.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
}

test('HTTP 替代查询按需返回关系候选，替代确认与单据下载标明替代',async t => {
  const {server} = await httpProject(t);
  const rivalQuote = await (await post(server,'/api/quote',
    {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]})).json();
  const rival = await (await post(server,'/api/orders',{
    requestId:'http-rival-corn',proof:rivalQuote.proof,
    pickup:{destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6}]}})).json();
  assert.equal(rival.number,'order-1');

  const altResponse = await post(server,'/api/alternatives',{pickup:BASE,lineSku:'corn'});
  assert.equal(altResponse.status,200);
  const alt = await altResponse.json();
  assert.deepEqual(alt.candidates.map(item => item.product.sku),['white-corn','buckwheat']);
  assert.equal(alt.origin.issue,'UNAVAILABLE');

  const quoteAgain = await (await post(server,'/api/quote',BASE)).json();
  assert.equal('candidates' in quoteAgain,false);
  assert.equal('relations' in quoteAgain,false);

  const white = alt.candidates[0];
  const applied = await post(server,'/api/orders',{
    requestId:'http-sub-1',proof:white.projection.proof,pickup:white.projection.pickup,
    substitution:{lineSku:'corn',candidateSku:'white-corn',relationId:'rel-corn-white',quantity:6,originPickup:BASE},
  });
  assert.equal(applied.status,201);
  const receipt = await applied.json();
  assert.equal(receipt.number,'order-2');
  assert.equal(receipt.total,29900);
  assert.equal(receipt.substitution.relationId,'rel-corn-white');

  const lookup = await (await fetch(server.url+'/api/order/http-sub-1')).json();
  assert.equal(lookup.substitution.replacement.sku,'white-corn');
  const csvResponse = await fetch(server.url+'/api/packing/http-sub-1');
  assert.equal(csvResponse.headers.get('content-disposition'),'attachment; filename="order-2.csv"');
  const csv = await csvResponse.text();
  assert.match(csv,/买手同意的替代/);
  assert.match(csv,/rel-corn-white/);
  assert.match(csv,/white-early/);

  const lineNotInOrder = await post(server,'/api/alternatives',{pickup:BASE,lineSku:'missing-line'});
  assert.equal(lineNotInOrder.status,400);
  assert.equal((await lineNotInOrder.json()).code,'INVALID_INPUT');
  const unknownProduct = await post(server,'/api/alternatives',{
    pickup:{destination:'expo',day:0,lines:[{sku:'ghost-sku',quantity:1}]},lineSku:'ghost-sku'});
  assert.equal(unknownProduct.status,404);
  assert.equal((await unknownProduct.json()).code,'UNKNOWN_PRODUCT');

  const catalog = await (await fetch(server.url+'/api/catalog')).json();
  assert.ok(catalog.records.every(row => !('relations' in row) && !('lots' in row)));
});
