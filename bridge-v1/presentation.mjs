export const presentationTemplates=[
  {id:'place',name:'地点与餐桌',subtitle:'餐厅 · 咖啡 · 景点 · 住处',description:'照片画廊、地址、价格、营业时间与有来源的地图坐标。',fields:['place.name','place.address','place.price','place.location']},
  {id:'tool',name:'工具与灵感',subtitle:'网站 · 软件 · AI · Skills',description:'用途、官网、项目仓库、适用平台、收费方式和亮点。',fields:['tool.name','tool.url','tool.repo_url','tool.platforms','tool.highlights']},
  {id:'product',name:'值得拥有',subtitle:'数码 · 家居 · 好物',description:'商品图片、型号、带来源的参数、参考价格及购买入口。',fields:['product.name','product.model','product.price','product.specs']},
  {id:'travel',name:'去远方',subtitle:'旅行 · 路线 · 城市',description:'宽幅影像、目的地、行程节点和计划天数。',fields:['travel.destination','travel.days','travel.stops']},
  {id:'recipe',name:'生活配方',subtitle:'菜谱 · 烘焙 · 饮品',description:'食材清单、份数、用时和分步做法。',fields:['recipe.servings','recipe.time_minutes','recipe.ingredients','recipe.steps']},
  {id:'article',name:'纸上片刻',subtitle:'文章 · 观点 · 教程',description:'阅读导语、正文摘录、相关链接和阅读用时。',fields:['article.lead','article.reading_minutes']},
  {id:'video',name:'影像留存',subtitle:'视频 · 图集 · 剧集',description:'封面、原平台信息、时长和章节节点。',fields:['video.duration_seconds','video.chapters']}
];
export function displayTemplateCatalog(){return {protocol_version:'1.0',templates:presentationTemplates,instructions:[
  '结果可选填写 presentation，template 必须来自目录；不确定时省略类型字段，不要为填满卡片编造数据。',
  '可用 primary_source_id 选择已保留 frame_N 图像作首图，并在结果 sources 中列出该帧。',
  'images 只能使用实际取得的 HTTP(S) 图片链接；不要把模板预览中的演示数据写进真实收藏。',
  'place.location 必须注明坐标系、事实状态及 source_ids；前端仅把有来源的 WGS84 坐标绘制到地图。其他坐标系保留并提供适配的外部地图入口。',
  '价格和参数须有来源及事实状态。展示字段不替代 entities、sources 和 unknowns。'
]};}
