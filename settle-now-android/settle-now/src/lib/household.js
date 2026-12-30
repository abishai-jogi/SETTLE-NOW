import { toPaise } from "./money.js";

export function suggestions(bills) {
  const items=new Map();
  for(const bill of bills){
    const label=bill.description?.trim().replace(/\s+/g," ");
    if(!label || label.length>80)continue;
    const key=label.toLowerCase();
    const prior=items.get(key);
    if(!prior)items.set(key,{label,count:1,last:bill.timestamp});
    else {
      prior.count++;
      if(bill.timestamp>prior.last){prior.label=label;prior.last=bill.timestamp;}
    }
  }
  for(const label of ["Curd","Curries","Milk"]){
    if(!items.has(label.toLowerCase()))items.set(label.toLowerCase(),{label,count:0,last:0});
  }
  return [...items.values()].sort((a,b)=>b.count-a.count||b.last-a.last).slice(0,3).map(i=>i.label);
}

// This week starts on Monday at local midnight. Keep the existing rolling month.
export function spending(bills,members,weekly,now=new Date()){
  const start=new Date(now);
  if(weekly){
    start.setHours(0,0,0,0);
    start.setDate(start.getDate()-(start.getDay()+6)%7);
  }else start.setTime(now.getTime()-30*86400000);
  const paid=new Map();
  let total=0;
  for(const b of bills){
    if(b.timestamp<start || b.timestamp>now)continue;
    const amount=b.amount_paise??toPaise(b.amount);
    if(!Number.isSafeInteger(amount)||amount<=0)continue;
    paid.set(b.payerId,(paid.get(b.payerId)||0)+amount);
    total+=amount;
  }
  const rows=members.filter(m=>!m.former||paid.has(m.id)).map(m=>({...m,totalPaid:(paid.get(m.id)||0)/100}));
  return {start,groupTotal:total/100,totals:rows.sort((a,b)=>b.totalPaid-a.totalPaid)};
}
