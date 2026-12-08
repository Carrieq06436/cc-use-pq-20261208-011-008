import {createHash} from 'node:crypto';
import {cleanPickup} from './contract.js';
import {evaluateDelivery, summarizeDelivery} from './delivery.js';

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function eligible(lots, slot, life, inventory) {
  const available = [];
  const excluded = {notReady:0, shelfLife:0, depleted:0};
  for (const lot of lots) {
    const quantity = inventory.get(lot.id) ?? 0;
    if (quantity === 0) {
      excluded.depleted++;
    } else if (lot.ready > slot.dispatch) {
      excluded.notReady += quantity;
    } else if (lot.expiry - slot.day < life) {
      excluded.shelfLife += quantity;
    } else {
      available.push({...lot,quantity});
    }
  }
  available.sort((a,b) => a.expiry-b.expiry || a.ready-b.ready || a.id.localeCompare(b.id));
  return {available,excluded};
}

function allocateLots(available,wanted) {
  const picked = [];
  let outstanding = wanted;
  for (const lot of available) {
    const take = Math.min(outstanding,lot.quantity);
    picked.push({id:lot.id,quantity:take,expiry:lot.expiry});
    outstanding -= take;
    if (!outstanding) break;
  }
  return picked;
}

// 按原配送条件评估单行：起订、线路、可发货日与售卖期共同决定可承诺批次。
// 报价与替代候选共用同一套规则，保证“符合原到货日及售卖时限”口径一致。
export function assessLine(catalog, inventory, request, destination, day) {
  const product = catalog.get(request.sku);
  const {sku,name,band,unit,price,min,life} = product;
  const row = {sku,name,band,unit,price,min,life,quantity:request.quantity};
  if (request.quantity < min) return {...row,issue:'MINIMUM'};
  const slot = evaluateDelivery(destination,day,band);
  if (slot.reason) return {...row,issue:slot.reason};
  const {available,excluded} = eligible(catalog.lots(sku),slot,life,inventory);
  const amount = available.reduce((sum,lot) => sum + lot.quantity,0);
  if (amount < request.quantity) {
    return {...row,issue:'UNAVAILABLE',available:amount,excluded,dispatch:slot.dispatch,arrival:slot.day};
  }
  return {...row,available:amount,dispatch:slot.dispatch,arrival:slot.day,
    lots:allocateLots(available,request.quantity),value:price * request.quantity};
}

function quoteLine(catalog, inventory, pickup, request) {
  return assessLine(catalog,inventory,request,pickup.destination,pickup.day);
}

export function pricePickup(catalog, inventory, input) {
  const pickup = cleanPickup(input);
  const lines = pickup.lines.map(row => quoteLine(catalog,inventory,pickup,row));
  const ready = lines.every(row => !row.issue);
  const viable = lines.filter(row => !row.issue);
  const consignments = summarizeDelivery(pickup.destination,viable);
  const subtotal = viable.reduce((sum,row) => sum+row.value,0);
  const freight = consignments.reduce((sum,item) => sum+item.charge,0);
  const quote = {
    pickup, destination:pickup.destination, lines, consignments, subtotal, freight,
    total:subtotal+freight, ready,
  };
  if (!ready) return {...quote,proof:null};
  // Remaining stock may change without changing any promise made by this quote.
  const promised = lines.map(({available,...line}) => line);
  return {...quote,proof:fingerprint({pickup,lines:promised,consignments,subtotal,freight})};
}

// 不扣库存、不判断余量的“原选择应计金额”：用于替代比较时的原单基线。
// 金额只取决于目录价、数量、温层与线路，和具体批次分配无关。
export function planPickup(catalog, input) {
  const pickup = cleanPickup(input);
  const lines = pickup.lines.map(request => {
    const product = catalog.get(request.sku);
    const slot = evaluateDelivery(pickup.destination,pickup.day,product.band);
    const base = {sku:product.sku,name:product.name,band:product.band,unit:product.unit,
      price:product.price,quantity:request.quantity,value:product.price*request.quantity};
    return slot.reason ? {...base,issue:slot.reason}
      : {...base,dispatch:slot.dispatch,arrival:slot.day};
  });
  const billable = lines.filter(row => !row.issue);
  const consignments = summarizeDelivery(pickup.destination,billable);
  const subtotal = billable.reduce((sum,row) => sum+row.value,0);
  const freight = consignments.reduce((sum,item) => sum+item.charge,0);
  return {
    destination:pickup.destination,day:pickup.day,pickup,lines,consignments,
    subtotal,freight,total:subtotal+freight,
  };
}
