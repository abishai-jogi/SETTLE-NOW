export const isAppleMobile = () => /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);

export function paymentLinks(profile,paise,reference) {
  if (!Number.isSafeInteger(paise) || paise<1) throw new Error("Invalid payment amount");
  const amount=Math.floor(paise/100)+"."+String(paise%100).padStart(2,"0");
  const tr="SN"+reference.replaceAll("-","");
  const fields={pa:profile.vpa,pn:profile.name,am:amount,cu:"INR",tr,tn:"Settle Now "+tr.slice(-8)};
  const params=Object.entries(fields).map(([k,v])=>k+"="+encodeURIComponent(v)).join("&");
  return {amount,upi:"upi://pay?"+params,google:"gpay://upi/pay?"+params};
}
