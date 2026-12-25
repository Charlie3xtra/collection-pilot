export const templates=[
  {id:'place',name:'地点与餐桌',short:'地点',en:'PLACES',icon:'pin',accent:'red',description:'餐厅、咖啡、景点与住处。把下一次出发留在地图上。'},
  {id:'tool',name:'工具与灵感',short:'工具',en:'TOOLS',icon:'spark',accent:'blue',description:'网站、软件、AI 与 Skills。把灵感变成顺手的工具。'},
  {id:'product',name:'值得拥有',short:'好物',en:'OBJECTS',icon:'box',accent:'yellow',description:'数码、家居与心动好物。比较参数，再做决定。'},
  {id:'travel',name:'去远方',short:'旅行',en:'JOURNEYS',icon:'compass',accent:'blue',description:'城市、山海与沿途风景。让路线慢慢成形。'},
  {id:'recipe',name:'生活配方',short:'菜谱',en:'RECIPES',icon:'bowl',accent:'yellow',description:'食材、用量与步骤。把收藏做成一餐。'},
  {id:'article',name:'纸上片刻',short:'阅读',en:'READING',icon:'text',accent:'paper',description:'文章、观点与教程。值得读，也值得再次翻开。'},
  {id:'video',name:'影像留存',short:'影像',en:'MOTION',icon:'play',accent:'red',description:'视频、图集与剧集。留住画面里的灵感。'}
];
export const templateIds=new Set(templates.map(x=>x.id));
export function safeUrl(value){try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)?url.href:null;}catch{return null;}}
export function chooseTemplate(item,raw,result,override){
  if(templateIds.has(override))return {template:override,origin:'manual'};
  if(templateIds.has(result?.presentation?.template))return {template:result.presentation.template,origin:'agent'};
  const kinds=new Set((result?.entities||[]).map(x=>x.kind));
  if(kinds.has('place'))return {template:'place',origin:'entities'};
  if(['website','software','skill'].some(x=>kinds.has(x)))return {template:'tool',origin:'entities'};
  if(kinds.has('product'))return {template:'product',origin:'entities'};
  if(kinds.has('travel'))return {template:'travel',origin:'entities'};
  if(kinds.has('recipe'))return {template:'recipe',origin:'entities'};
  const text=(item.title+' '+(raw.description||raw.intro||'')).slice(0,6000);
  for(const [id,pattern] of [
    ['recipe',/菜谱|做法|食谱|烘焙|下厨|空气炸锅|食材/],
    ['place',/咖啡厅|咖啡店|餐厅|探店|人均|民宿|酒店|美术馆|博物馆|茶馆|露营地/],
    ['travel',/旅行|旅游|徒步|看海|白崖|景点|自驾|日出|雪山|海边|旅游攻略|旅行攻略|迪士尼/],
    ['tool',/网站|软件|开源|工具|插件|技能|GitHub|Skills|AI工具|效率|网盘/i],
    ['product',/参数|评测|值得买|选购|耳机|相机|显示器|键盘|充电器|笔记本|手机|平板|手表/]
  ])if(pattern.test(text))return {template:id,origin:'suggested'};
  if(item.platform==='coolapk')return {template:'article',origin:'source'};
  return {template:'video',origin:'source'};
}
export function resolveLocation(presentation,sources=[]){
  const point=presentation?.place?.location;
  const ids=new Set(sources.map(s=>s.id));
  if(!point||!Number.isFinite(point.lat)||!Number.isFinite(point.lng)||Math.abs(point.lat)>90||Math.abs(point.lng)>180||!['source_claim','externally_verified'].includes(point.status)||!Array.isArray(point.source_ids)||!point.source_ids.length||point.source_ids.some(id=>!ids.has(id)))return null;
  return {...point,embeddable:point.coordinate_system==='wgs84'};
}
