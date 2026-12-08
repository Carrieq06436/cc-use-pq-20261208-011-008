import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {strict as assert} from 'node:assert';
import {build} from './build.js';
import {openChromium,view} from './browser.js';
import {collectPage} from './trace.js';
import {startMarket} from '../market/http.js';

const PICKUP = {destination:'hangzhou',day:2,lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:4}]};
const ORIGINAL_TOTALS = ['¥234.00','¥41.00','¥275.00'];
const WHITE_TOTALS = ['¥258.00','¥41.00','¥299.00'];

async function setQuantity(page,sku,value) {
  const input = page.locator('[data-quantity="'+sku+'"]');
  await input.fill(String(value));
  await input.press('Tab');
}

// 另一位买手：在真实 Chromium 页面里用同源 fetch 完成一次报价+确认，
// 与主买手共用同一个账本队列，构成真实的并发争抢。
async function rivalOrder(browser,url,{requestId,sku,quantity}) {
  const context = await browser.newContext({viewport:{width:1280,height:900}});
  const errors = [];
  try {
    const page = await context.newPage();
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(url);
    await page.locator('body[data-ready="true"]').waitFor();
    const result = await page.evaluate(async ({url,requestId,sku,quantity}) => {
      const quoteResponse = await fetch(url+'/api/quote',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({destination:'hangzhou',day:2,lines:[{sku,quantity}]}),
      });
      const quote = await quoteResponse.json();
      const orderResponse = await fetch(url+'/api/orders',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({requestId,proof:quote.proof,
          pickup:{destination:'hangzhou',day:2,lines:[{sku,quantity}]}}),
      });
      return {status:orderResponse.status,receipt:await orderResponse.json()};
    },{url,requestId,sku,quantity});
    assert.equal(result.status,201,JSON.stringify(result.receipt));
    assert.deepEqual(errors,[]);
    return result.receipt;
  } finally {
    await context.close();
  }
}

async function totalsOf(page,scope) {
  return page.locator(scope+' .totals dd').allTextContents();
}

function timingFromTrace(trace) {
  const marks = trace.marks;
  const altRequests = [];
  for (let seq = 1; ; seq++) {
    const start = marks['sub-alt-'+seq+'-start'];
    const ready = marks['sub-alt-'+seq+'-ready'];
    if (!Number.isFinite(start) || !Number.isFinite(ready)) break;
    altRequests.push({seq,markMs:Number((ready-start).toFixed(1))});
  }
  const acceptAttempts = [];
  for (let attempt = 1; ; attempt++) {
    const start = marks['sub-accept-'+attempt+'-start'];
    const result = marks['sub-confirm-'+attempt+'-result'];
    const error = marks['sub-confirm-'+attempt+'-error'];
    if (!Number.isFinite(start)) break;
    acceptAttempts.push({
      attempt,
      outcome:Number.isFinite(result) ? 'confirmed' : (Number.isFinite(error) ? 'changed' : 'pending'),
      waitMs:Number((Number.isFinite(result) ? result : error)-start).toFixed(1),
    });
  }
  const apiNetwork = trace.assets
    .filter(asset => asset.path.startsWith('/api/'))
    .map(asset => ({path:asset.path,durationMs:Number(asset.duration.toFixed(1)),
      networkBytes:asset.network,encodedBytes:asset.encoded}));
  const scriptAssets = trace.assets
    .filter(asset => asset.path.startsWith('/assets/') && asset.path.endsWith('.js'))
    .map(asset => ({name:asset.path.slice('/assets/'.length),startMs:Number(asset.start.toFixed(1)),
      durationMs:Number(asset.duration.toFixed(1)),networkBytes:asset.network,
      encodedBytes:asset.encoded}));
  return {
    altRequests,
    choiceToFirstAcceptMs:Number.isFinite(marks['sub-choice']) && Number.isFinite(marks['sub-accept-1-start'])
      ? Number((marks['sub-accept-1-start']-marks['sub-choice']).toFixed(1)) : null,
    acceptAttempts,
    apiNetwork,
    scriptAssets,
  };
}

async function runScenario(browser,directory,kind,shotDir) {
  const server = await startMarket(directory,{extra:0});
  const errors = [];
  let buyer = null;
  const race = {kind};
  let receiptNumber;
  let requestId;
  let csvChecks;
  const screenshots = [];
  const shot = async (name,selector) => {
    if (!shotDir || !buyer) return;
    const file = join(shotDir,name);
    await buyer.page.locator(selector).screenshot({path:file});
    screenshots.push(file);
  };
  try {
    buyer = await view(browser,server.url,'desk',errors);
    const {page} = buyer;
    // 原单：鲜食玉米 corn × 6 与常温杂粮 oat × 4 同一张单。
    await page.locator('[data-add="corn"]').click();
    await page.locator('[data-add="oat"]').click();
    await page.locator('#cart-open').click();
    await page.locator('#quote:not([disabled])').waitFor();
    await setQuantity(page,'corn',6);
    await setQuantity(page,'oat',4);
    await page.locator('#destination').selectOption('hangzhou');
    await page.locator('#delivery-day').selectOption('2');
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="true"]').waitFor();
    const firstQuoteText = await page.locator('#quote-result').textContent();
    assert.match(firstQuoteText,/corn-late × 6/);
    assert.match(firstQuoteText,/oat-early × 4/);
    const originalTotals = await totalsOf(page,'#quote-result');
    assert.deepEqual(originalTotals,ORIGINAL_TOTALS);

    // 另一位买手先拿走原鲜食批次 corn-late × 6。
    const cornRival = await rivalOrder(browser,server.url,{
      requestId:'rival-corn-'+kind,sku:'corn',quantity:6});
    race.rivalCorn = {number:cornRival.number,batch:cornRival.lines[0].lots[0].id};
    assert.equal(cornRival.number,'order-1');
    assert.equal(cornRival.lines[0].lots[0].id,'corn-late');

    // 买手重新核算：corn 行成为缺货行（corn-late 仅剩 2，corn-early 受售卖期排除）。
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="false"]').waitFor();
    const shortageText = await page.locator('#quote-result').textContent();
    assert.match(shortageText,/库存不足/);
    assert.match(shortageText,/可用 2/);
    await page.locator('[data-substitute="corn"]').waitFor();

    // 从缺货行发起替代：按需加载替代模块与候选请求。
    await page.locator('[data-substitute="corn"]').click();
    await page.locator('#substitution[data-ready="true"]').waitFor();
    await page.locator('[data-candidate="white-corn"]').waitFor();
    await page.locator('[data-candidate="buckwheat"]').waitFor();
    const panelText = await page.locator('#substitution').textContent();
    assert.match(panelText,/同品类鲜食玉米/);
    assert.match(panelText,/跨温层|常温杂粮/);
    const whiteAssessment = await page.locator(
      '[data-candidate="white-corn"] [data-assessment]').textContent();
    assert.match(whiteAssessment,/white-early × 6/);
    assert.equal(await page.locator(
      '[data-candidate="white-corn"] .sub-projection').getAttribute('data-projection-total'),'29900');
    assert.equal(await page.locator(
      '[data-candidate="buckwheat"] .sub-projection').getAttribute('data-projection-total'),'23350');
    const originTotals = await totalsOf(page,'.sub-origin');
    assert.deepEqual(originTotals,ORIGINAL_TOTALS);

    if (kind === 'available') {
      // 拒绝路径：放弃替代面板后仍回到原报价，原始缺货行与采购单选择都在。
      await page.locator('#sub-reject').click();
      await page.locator('#substitution').waitFor({state:'detached'});
      assert.equal(await page.locator('[data-substitute="corn"]').count(),1);
      assert.equal(await page.locator('#count').textContent(),'2');
      assert.equal(await page.locator('#cart-lines tbody tr').count(),2);
      assert.equal(await page.locator('[data-quantity="corn"]').inputValue(),'6');
      race.rejectRoundTrip = true;
      // 买手仍可再次从同一缺货行发起替代。
      await page.locator('[data-substitute="corn"]').click();
      await page.locator('#substitution[data-ready="true"]').waitFor();
      await page.locator('[data-candidate="white-corn"]').waitFor();
      await page.locator('[data-candidate="buckwheat"]').waitFor();
    }

    // 买手明确选择白糯玉米候选。
    await page.locator('input[data-choice="white-corn"]').check();
    await page.locator('#sub-accept:not([disabled])').waitFor();
    assert.match(await page.locator('#sub-choice-summary').textContent(),/鲜食白糯玉米/);
    assert.match(await page.locator('[data-delta]').textContent(),/\+¥24\.00/);
    await shot('substitution-'+kind+'-comparison.png','#substitution');

    if (kind === 'stolen') {
      // 对照分支：候选 white-early 在接受前被另一位买手订走。
      const whiteRival = await rivalOrder(browser,server.url,{
        requestId:'rival-white-stolen',sku:'white-corn',quantity:6});
      race.rivalCandidate = {number:whiteRival.number,batch:whiteRival.lines[0].lots[0].id};
      assert.equal(whiteRival.number,'order-2');
      assert.equal(whiteRival.lines[0].lots[0].id,'white-early');

      await page.locator('#sub-accept').click();
      await page.locator('#sub-recheck[role="alert"]:visible').waitFor();
      const recheckText = await page.locator('#sub-recheck').textContent();
      assert.match(recheckText,/已保留/);
      assert.match(recheckText,/未自动改选/);
      assert.match(recheckText,/white-late/);
      assert.equal(await page.locator('input[data-choice="white-corn"]').isChecked(),true);
      assert.equal(await page.locator('input[data-choice="buckwheat"]').isChecked(),false);
      assert.equal(await page.locator('#receipt').count(),0);
      race.firstAcceptStatus = server.requests
        .filter(item => item.path === '/api/orders').at(-1)?.status;
      assert.equal(race.firstAcceptStatus,409);
      await shot('substitution-stolen-recheck.png','#substitution');

      // 买手手动重新核对同一选择：候选改由 white-late 承诺，选择不被替换。
      await page.locator('#sub-reload').click();
      await page.locator('#substitution[data-reload-count="2"]').waitFor();
      await page.locator('[data-candidate="white-corn"] [data-assessment]')
        .filter({hasText:'white-late × 6'}).waitFor();
      assert.equal(await page.locator('input[data-choice="white-corn"]').isChecked(),true);
      await page.locator('#sub-accept:not([disabled])').waitFor();
      await page.locator('#sub-accept').click();
      receiptNumber = 'order-3';
      await page.locator('#receipt[data-number="order-3"]').waitFor();
      race.finalOrder = 'order-3';
    } else {
      // 对照分支：候选仍可订，直接接受。
      await page.locator('#sub-accept').click();
      receiptNumber = 'order-2';
      await page.locator('#receipt[data-number="order-2"]').waitFor();
      race.finalOrder = 'order-2';
    }

    // 核对实际接受动作后的单据内容与整单金额。
    const receiptText = await page.locator('#receipt').textContent();
    assert.match(receiptText,/买手同意的替代/);
    assert.match(receiptText,/真空甜糯玉米/);
    assert.match(receiptText,/鲜食白糯玉米/);
    assert.match(receiptText,/rel-corn-white/);
    assert.match(receiptText,/买手同意替代/);
    const receiptTotals = await totalsOf(page,'#receipt');
    assert.deepEqual(receiptTotals,WHITE_TOTALS);
    await shot('substitution-'+kind+'-receipt.png','#receipt');
    requestId = await page.locator('#order-key').inputValue();
    assert.ok(/^req-[0-9a-f-]+$/.test(requestId));

    const apiReceipt = await (await fetch(server.url+'/api/order/'+encodeURIComponent(requestId))).json();
    assert.equal(apiReceipt.number,receiptNumber);
    assert.equal(apiReceipt.substitution.relationId,'rel-corn-white');
    assert.equal(apiReceipt.substitution.original.sku,'corn');
    assert.equal(apiReceipt.substitution.replacement.sku,'white-corn');
    assert.equal(apiReceipt.substitution.originPickup.lines.length,2);
    const expectedBatch = kind === 'stolen' ? 'white-late' : 'white-early';
    assert.equal(apiReceipt.lines.find(row => row.sku==='white-corn').lots[0].id,expectedBatch);
    assert.equal(server.ledger.state().orders,kind === 'stolen' ? 3 : 2);

    // 下载并核对最后单据（供货清单 CSV）。
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#packing-download').click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(),receiptNumber+'.csv');
    const csv = await readFile(await download.path(),'utf8');
    csvChecks = {
      filename:download.suggestedFilename(),
      hasSubstitutionSection:/买手同意的替代/.test(csv),
      hasRelationId:/rel-corn-white/.test(csv),
      hasOriginalName:/真空甜糯玉米（corn）/.test(csv),
      hasReplacementName:/鲜食白糯玉米（white-corn）/.test(csv),
      hasAgreedAnnotation:/买手同意替代：由 真空甜糯玉米（corn）换为 鲜食白糯玉米（white-corn）/.test(csv),
      containsExpectedBatch:csv.includes(expectedBatch),
      containsWhiteEarly:csv.includes('white-early'),
      containsWhiteLate:csv.includes('white-late'),
      containsCornEarly:csv.includes('corn-early'),
    };
    assert.ok(csvChecks.hasSubstitutionSection);
    assert.ok(csvChecks.hasRelationId);
    assert.ok(csvChecks.hasOriginalName);
    assert.ok(csvChecks.hasReplacementName);
    assert.ok(csvChecks.hasAgreedAnnotation);
    assert.ok(csvChecks.containsExpectedBatch);
    if (kind === 'stolen') {
      assert.ok(!csvChecks.containsWhiteEarly,'被订走的 white-early 不应出现在最终清单');
      assert.ok(csvChecks.containsWhiteLate);
    } else {
      assert.ok(csvChecks.containsWhiteEarly);
      assert.ok(!csvChecks.containsWhiteLate,'未使用的 white-late 不应出现在清单');
    }
    assert.ok(!csvChecks.containsCornEarly,'原 corn-early 批次从未被本单承诺');

    const trace = await page.evaluate(collectPage);
    const timings = timingFromTrace(trace);
    const altChunk = timings.scriptAssets.find(asset => asset.name.includes('alternatives-'));
    assert.ok(altChunk,'替代办理的按需脚本分包没有在真实浏览器中加载');
    assert.ok(altChunk.networkBytes > 0);
    assert.deepEqual(errors,[]);
    return {
      kind,ok:true,browserRelease:buyer.release,
      originalTotals,receiptNumber,requestId,receiptTotals,
      substitution:apiReceipt.substitution,
      allocatedBatch:expectedBatch,
      lazyAlternativesChunk:altChunk,
      race,csvChecks,timings,screenshots,
      marks:trace.marks,
      api:server.requests.filter(item => item.path.startsWith('/api/')),
      pageErrors:errors,
    };
  } catch (error) {
    return {kind,ok:false,error:error.message,stack:error.stack,race,
      api:server.requests.filter(item => item.path.startsWith('/api/')),pageErrors:errors};
  } finally {
    if (buyer) await buyer.context.close().catch(() => {});
    await server.close();
  }
}

export async function measureSubstitution(root) {
  await mkdir(root,{recursive:true});
  const directory = join(root,'split');
  const shotDir = join(root,'shots');
  await mkdir(shotDir,{recursive:true});
  const manifest = await build(directory,'split');
  const browser = await openChromium();
  const browserVersion = browser.version();
  const scenarios = [];
  try {
    for (const kind of ['available','stolen']) {
      const evidence = await runScenario(browser,directory,kind,shotDir);
      scenarios.push(evidence);
      if (!evidence.ok) throw new Error('替代浏览器对照失败（'+kind+'）：'+evidence.error);
      const first = evidence.timings.altRequests[0];
      const finalAttempt = evidence.timings.acceptAttempts.at(-1);
      const altNetwork = evidence.timings.apiNetwork.find(item => item.path === '/api/alternatives');
      console.log([
        '替代对照 '+kind,
        'Chromium '+browserVersion,
        '候选请求 '+first.markMs+' ms（网络 '+
          (altNetwork ? altNetwork.durationMs+' ms' : '?')+'）',
        '确认等待 '+finalAttempt.waitMs+' ms（'+finalAttempt.outcome+'，第 '+finalAttempt.attempt+' 次）',
        '单据 '+evidence.receiptNumber+' · 合计 '+evidence.receiptTotals[2],
        '批次 '+evidence.allocatedBatch,
      ].join(' · '));
    }
  } finally {
    await browser.close();
  }
  const report = {
    generatedAt:new Date().toISOString(),
    browser:browserVersion,
    release:manifest.id,
    mode:manifest.mode,
    requirement:'真实 Chromium 对照：候选仍可订 vs 接受前被别人订走；记录候选请求与确认等待',
    scenarios,
  };
  const reportPath = join(root,'substitution-report.json');
  await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log('替代办理浏览器证据 '+reportPath);
  return report;
}
