// 买手办理替代时只承认这里登记的商品关系。
// 关系由展会配货台维护：缺货行只能沿明确登记的边找到候选，
// 不会按分类或相似度自动拼凑备选目录。
export const substitutionRelations = Object.freeze([
  Object.freeze({
    id:'rel-corn-white',
    from:'corn',
    to:'white-corn',
    kind:'same-fresh',
    label:'同品类鲜食玉米',
    note:'同为冷藏鲜食玉米，按原到货日重新核验可发货批次与到货后售卖期；候选单价与起订量可能不同，冷藏运费按盒数合并计算。',
  }),
  Object.freeze({
    id:'rel-corn-buckwheat',
    from:'corn',
    to:'buckwheat',
    kind:'cross-band',
    label:'鲜食玉米转常温杂粮',
    note:'登记的跨温层替代关系：候选走常温线路，不再产生冷藏附加费，运费按常温总件数重新合并；买手需自行确认品类与售卖安排。',
  }),
]);

const relationIndex = new Map(substitutionRelations.map(relation => [relation.id,relation]));

export function relationsFor(sku) {
  return substitutionRelations.filter(relation => relation.from === sku);
}

export function getRelation(id) {
  return relationIndex.get(id) ?? null;
}
