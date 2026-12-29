// Costs in thousands of tokens. Both bars share a zero baseline.
export function chart(series) {
  const bar = (x,y,w,color) => '<rect x="'+x+'" y="'+y+'" width="'+w+'" height="22" rx="3" fill="'+color+'"/>';
  const label = (x,y,text,size=16,color='#183244')=>'<text x="'+x+'" y="'+y+'" font-size="'+size+'" fill="'+color+'">'+text+'</text>';
  const scale = n=>n/690;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="462" viewBox="0 0 960 462" font-family="system-ui,sans-serif" role="img" aria-labelledby="title"><title id="title">Total tokens for conditions B and C in three series. One retry reversed the savings in series 3.</title>'+
    '<rect width="960" height="462" rx="16" fill="#f4f8fa"/>'+
    label(34,47,'When one retry changes the result',27)+
    [[34,'#426189','B · Shared code'],[270,'#148575','C · Contracts only'],[524,'#cf5926','Additional response']].map(([x,color,text])=>bar(x,73,22,color)+label(x+32,90,text)).join('')+
    series.map(({groups:[,b,c],delta},i)=>{
      const y=129+i*97;
      return label(34,y+20,['Pro','Low · 1','Low · 2'][i],19)+label(34,y+48,delta,17,c.total>b.total?'#b44c22':'#096557')+
        bar(168,y,scale(b.total),'#426189')+label(180+scale(b.total),y+17,b.total.toLocaleString('en-US'))+
        bar(168,y+32,scale(c.initial),'#148575')+bar(168+scale(c.initial),y+32,scale(c.retry),'#cf5926')+
        label(180+scale(c.total),y+49,c.total.toLocaleString('en-US')+(c.retry?'  (includes 28,319 retry tokens)':''));
    }).join('')+label(34,437,'Tokens per condition · three completed runs each · percent change from B to C',15,'#496474')+'</svg>\n';
}
