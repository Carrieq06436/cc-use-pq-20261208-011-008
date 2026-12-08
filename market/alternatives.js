import {cleanAlternativeRequest} from './contract.js';
import {assessLine, planPickup, pricePickup} from './allocation.js';
import {relationsFor} from './relations.js';

// 缺货行发起的替代办理：
// - 候选只来自 relations.js 中明确登记的商品关系，不返回完整目录；
// - 每个候选都按原配送地、原到货日和候选自身的最少售卖天数评估；
// - projection 是“用候选替换该行后”的整单真实报价（含运费与指纹），
//   供买手比较整单变化并作为接受前的核算依据。
export function buildAlternatives(catalog, inventory, input) {
  const {pickup,lineSku} = cleanAlternativeRequest(input);
  const originRequest = pickup.lines.find(line => line.sku === lineSku);
  const origin = assessLine(catalog,inventory,originRequest,pickup.destination,pickup.day);
  const originPlan = planPickup(catalog,pickup);
  const candidates = relationsFor(lineSku).map(relation => {
    const assessment = assessLine(catalog,inventory,
      {sku:relation.to,quantity:originRequest.quantity},pickup.destination,pickup.day);
    const swappedLines = pickup.lines.map(line => line.sku === lineSku
      ? {sku:relation.to,quantity:originRequest.quantity}
      : line);
    const projection = pricePickup(catalog,inventory,{
      destination:pickup.destination,day:pickup.day,lines:swappedLines,
    });
    const product = catalog.get(relation.to);
    return {
      relation: {id:relation.id,label:relation.label,kind:relation.kind,note:relation.note},
      product: {
        sku:product.sku,name:product.name,unit:product.unit,price:product.price,
        band:product.band,min:product.min,life:product.life,description:product.description,
      },
      requested: originRequest.quantity,
      assessment,
      projection,
    };
  });
  return {
    lineSku,
    destination:pickup.destination,
    day:pickup.day,
    origin,
    originPlan,
    candidates,
  };
}
