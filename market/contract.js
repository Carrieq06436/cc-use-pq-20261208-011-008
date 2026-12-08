export class MarketError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function demand(ok, status, code, message, detail) {
  if (!ok) throw new MarketError(status, code, message, detail);
}

export function integer(value, min, max, field) {
  demand(Number.isSafeInteger(value) && value >= min && value <= max,
    400, 'INVALID_INPUT', field + '不在允许范围');
  return value;
}

export function identity(value, field) {
  demand(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value),
    400, 'INVALID_INPUT', field + '格式错误');
  return value;
}

export function exactKeys(value, fields, name) {
  demand(value && typeof value === 'object' && !Array.isArray(value),
    400, 'INVALID_INPUT', name + '必须为对象');
  demand(Object.keys(value).every(key => fields.includes(key)),
    400, 'INVALID_INPUT', name + '包含未知字段');
  return value;
}

export function cleanPickup(input) {
  exactKeys(input, ['destination','day','lines'], '询价');
  const destination = identity(input.destination, '配送地');
  const day = integer(input.day, 0, 6, '配送日');
  demand(Array.isArray(input.lines) && input.lines.length >= 1 && input.lines.length <= 12,
    400, 'INVALID_INPUT', '需选择一至十二种商品');
  const seen = new Set();
  const lines = input.lines.map(line => {
    exactKeys(line, ['sku','quantity'], '商品');
    const sku = identity(line.sku, '商品编号');
    demand(!seen.has(sku), 400, 'INVALID_INPUT', '一个商品只能出现一次');
    seen.add(sku);
    return {sku, quantity:integer(line.quantity, 1, 300, '数量')};
  });
  lines.sort((a,b) => a.sku.localeCompare(b.sku));
  return {destination, day, lines};
}

export function cleanPurchase(input) {
  exactKeys(input,['requestId','proof','pickup','substitution'],'确认');
  const requestId = identity(input.requestId,'确认编号');
  demand(typeof input.proof === 'string' && /^[0-9a-f]{64}$/.test(input.proof),
    400,'INVALID_INPUT','报价指纹无效');
  const pickup = cleanPickup(input.pickup);
  const substitution = input.substitution == null ? null : cleanSubstitution(input.substitution,pickup);
  return {requestId,proof:input.proof,pickup,substitution};
}

export function cleanAlternativeRequest(input) {
  exactKeys(input,['pickup','lineSku'],'替代查询');
  const pickup = cleanPickup(input.pickup);
  const lineSku = identity(input.lineSku,'缺货商品编号');
  demand(pickup.lines.some(line => line.sku === lineSku),
    400,'INVALID_INPUT','替代查询必须来自采购单中的缺货行');
  return {pickup,lineSku};
}

// 替代决定必须与整单报价严格对应：只允许更换发起行，其余原行（含数量）保持不变。
export function cleanSubstitution(input,pickup) {
  exactKeys(input,['lineSku','candidateSku','relationId','quantity','originPickup'],'替代确认');
  const lineSku = identity(input.lineSku,'原商品编号');
  const candidateSku = identity(input.candidateSku,'替代商品编号');
  const relationId = identity(input.relationId,'替代关系编号');
  const quantity = integer(input.quantity,1,300,'替代数量');
  demand(lineSku !== candidateSku,400,'INVALID_INPUT','替代商品不能与原商品相同');
  const originPickup = cleanPickup(input.originPickup);
  demand(originPickup.destination === pickup.destination && originPickup.day === pickup.day,
    400,'INVALID_INPUT','替代必须沿用原配送地与到货日');
  const originLine = originPickup.lines.find(line => line.sku === lineSku);
  demand(originLine && originLine.quantity === quantity,
    400,'INVALID_INPUT','原始选择中缺少被替代行或其数量与替代决定不一致');
  demand(!pickup.lines.some(line => line.sku === lineSku),
    400,'INVALID_INPUT','替代后的报价仍包含原缺货行');
  const candidateLine = pickup.lines.find(line => line.sku === candidateSku);
  demand(candidateLine && candidateLine.quantity === quantity,
    400,'INVALID_INPUT','替代报价中的候选行与已确认的替代决定不一致');
  const sameOtherLines = (origin,current) =>
    origin.length === current.length &&
    origin.every(line => current.some(other => other.sku === line.sku && other.quantity === line.quantity));
  const originOthers = originPickup.lines.filter(line => line.sku !== lineSku);
  const currentOthers = pickup.lines.filter(line => line.sku !== candidateSku);
  demand(sameOtherLines(originOthers,currentOthers),
    400,'INVALID_INPUT','替代只能更换缺货行，仍可供应的原行必须原样保留');
  return {lineSku,candidateSku,relationId,quantity,originPickup};
}

export const catalogueGroups = Object.freeze([
  {id:'grain',label:'高原杂粮'},
  {id:'fresh',label:'鲜食玉米'},
  {id:'roots',label:'薯类产品'},
]);

export function money(minor) {
  return '¥' + (minor / 100).toFixed(2);
}

export function businessDay(day) {
  return new Intl.DateTimeFormat('zh-CN',{
    timeZone:'Asia/Shanghai', month:'long', day:'numeric',
  }).format(new Date(Date.UTC(2026, 10, 15 + day)));
}
