// Refresh expiring transport URLs without rewriting the captured content.
module.exports=function refreshPointers(previous,current){
 const next={...previous};
 for(const field of ['cover','imageUrls','playbackUrls']){
  const value=current[field];
  if(typeof value==='string'&&value.trim())next[field]=value;
  if(Array.isArray(value)&&value.length&&value.every(x=>typeof x==='string'))next[field]=[...value];
 }
 return next;
};
