export async function runPool(items,concurrency,execute,{stop=()=>false}={}){
 if(!Number.isInteger(concurrency)||concurrency<1||concurrency>5)throw new Error('concurrency must be 1..5');
 let next=0;const outcomes=[];
 await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{
  while(next<items.length&&!stop()){const index=next++;outcomes[index]=await execute(items[index],index);}
 }));
 return outcomes.filter(x=>x!==undefined);
}
