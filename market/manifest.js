import {businessDay,money} from './contract.js';

function csv(value) {
  let text = String(value);
  if (/^[=+@\-\t\r]/.test(text)) text = "'"+text;
  return '"'+text.replaceAll('"','""')+'"';
}

function separators(sheet) {
  return '﻿'+sheet.map(row => row.map(csv).join(',')).join('\r\n')+'\r\n';
}

function bandName(band) {
  return band === 'chilled' ? '冷藏' : '常温';
}

export function packingGroups(receipt) {
  const groups = new Map(receipt.consignments.map(consignment => [consignment.band,{
    ...consignment,
    parcels:[],
  }]));
  for (const row of receipt.lines) {
    const target = groups.get(row.band);
    for (const lot of row.lots) {
      target.parcels.push({
        batch:lot.id,expiry:lot.expiry,quantity:lot.quantity,sku:row.sku,
        name:row.name,unit:row.unit,
      });
    }
  }
  return [...groups.values()];
}

export function dispatchSheet(receipt) {
  const sheet = [
    ['供货确认',receipt.number],
    ['确认编号',receipt.requestId],
    ['配送地',receipt.destination],
    ['到货日',businessDay(receipt.day)],
    ['商品小计',money(receipt.subtotal)],
    ['发运费用',money(receipt.freight)],
    ['合计',money(receipt.total)],
  ];
  if (receipt.substitution) {
    const substitution = receipt.substitution;
    sheet.push([],['买手同意的替代','关系：'+substitution.relationLabel+'（'+substitution.relationId+'）']);
    sheet.push(['原选择',
      substitution.original.name+'（'+substitution.original.sku+'）',
      substitution.original.quantity+' '+substitution.original.unit,
      '目录单价',money(substitution.original.price)]);
    sheet.push(['买手同意替代为',
      substitution.replacement.name+'（'+substitution.replacement.sku+'）',
      substitution.replacement.quantity+' '+substitution.replacement.unit,
      '目录单价',money(substitution.replacement.price)]);
    sheet.push(['关系说明',substitution.relationNote]);
  }
  sheet.push([],
    ['温层','发货','到货','数量','运费'],
  );
  const groups = packingGroups(receipt);
  for (const group of groups) {
    sheet.push([bandName(group.band),businessDay(group.dispatch),businessDay(group.arrival),
      group.units,money(group.charge)]);
  }
  sheet.push([],['温层','商品编号','展品','计量单位','批次','批次数量','到期','替代标注']);
  const substitution = receipt.substitution ?? null;
  const replacementSku = substitution?.replacement.sku ?? null;
  const annotation = substitution
    ? '买手同意替代：由 '+substitution.original.name+'（'+substitution.original.sku+
      '）换为 '+substitution.replacement.name+'（'+substitution.replacement.sku+'）'
    : '';
  for (const group of groups) {
    for (const row of group.parcels) {
      sheet.push([bandName(group.band),row.sku,row.name,row.unit,row.batch,row.quantity,businessDay(row.expiry),
        row.sku === replacementSku ? annotation : '']);
    }
  }
  return separators(sheet);
}
