import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS={
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods":"POST, OPTIONS"
};

const MODEL_CANDIDATES=["gemini-3.5-pro","gemini-3.5-flash","gemini-3.5-flash-lite"];

function json(body:unknown,status=200){
  return new Response(JSON.stringify(body),{status,headers:{...CORS,"content-type":"application/json"}});
}

function splitDataUrl(dataUrl:string){
  const m=/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl||"");
  return m?{mediaType:m[1],data:m[2]}:null;
}

function cleanJsonText(text:string){
  return String(text||"")
    .replace(/^```json\s*/i,"")
    .replace(/^```\s*/i,"")
    .replace(/```\s*$/i,"")
    .trim();
}

function parseJsonLoose(text:string){
  const cleaned=cleanJsonText(text);
  try{return JSON.parse(cleaned)}catch{}
  const start=cleaned.indexOf("{");
  const end=cleaned.lastIndexOf("}");
  if(start>=0&&end>start){
    const chunk=cleaned.slice(start,end+1);
    try{return JSON.parse(chunk)}catch{}
  }
  return null;
}

function num(v:any){
  if(typeof v==="string")v=v.replace(",",".").replace(/[^0-9.+-]/g,"");
  const n=Number(v);
  return Number.isFinite(n)?Math.max(0,n):null;
}

async function analyzeWithGemini(system:string,parts:any[]){
  const apiKey=Deno.env.get("GEMINI_API_KEY");
  if(!apiKey)throw new Error("GEMINI_API_KEY não configurada no Supabase.");

  let lastErr="";
  for(const model of MODEL_CANDIDATES){
    try{
      const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{
        method:"POST",
        headers:{"content-type":"application/json","x-goog-api-key":apiKey},
        body:JSON.stringify({
          systemInstruction:{role:"system",parts:[{text:system}]},
          contents:[{role:"user",parts}],
          generationConfig:{
            responseMimeType:"application/json",
            temperature:0.05,
            maxOutputTokens:1400
          }
        })
      });
      const j=await r.json();
      if(!r.ok){
        lastErr=j?.error?.message||`HTTP ${r.status}`;
        continue;
      }
      const text=(j?.candidates?.[0]?.content?.parts||[]).map((p:any)=>p.text||"").join("\n").trim();
      if(!text){
        lastErr=j?.promptFeedback?.blockReason||"Resposta vazia";
        continue;
      }
      const parsed=parseJsonLoose(text);
      if(!parsed){
        lastErr=`${model} devolveu resposta não-JSON`;
        continue;
      }
      return parsed;
    }catch(e){
      lastErr=e?.message||String(e);
    }
  }
  throw new Error(lastErr||"Nenhum modelo IA devolveu uma análise válida.");
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:CORS});
  if(req.method!=="POST")return json({error:"Method not allowed"},405);

  try{
    const {description,imageData,language}=await req.json();
    const lang=language==="fr"?"fr":"pt";
    const langName=lang==="fr"?"French (français)":"European Portuguese (português de Portugal)";

    if(!String(description||"").trim()&&!imageData){
      return json({error:lang==="fr"?"Ajoute une description ou une photo.":"Adiciona uma descrição ou fotografia."},400);
    }

    const system=`You are the nutrition vision engine inside JP GYM. Your priority is REALISTIC portion estimation, not generic calorie guessing.

ANALYSIS METHOD:
1. Treat exact user text as ground truth for ingredient identity, brand, quantity and cooking method.
2. If a readable nutrition label is visible, use the label values and scale them to the consumed amount.
3. For a normal meal photo, first identify every visible component and estimate its cooked weight in grams using count, thickness, plate geometry and typical serving sizes.
4. Calculate calories and macros component-by-component using realistic cooked-food nutrition densities.
5. Add oil, sauces, cheese, dressings and spreads only when visible, stated, or strongly implied. If the user says none was used, add none.
6. Sanity-check total calories against macros: approximately 4 kcal/g protein + 4 kcal/g carbs + 9 kcal/g fat. Re-evaluate obviously inconsistent totals.
7. Avoid fake precision. This is an estimate, but it must be plausible for the actual portion shown.

Return ONLY one valid JSON object and NOTHING else, using exactly these keys:
{"description":string,"calories":number,"protein_g":number,"carbs_g":number,"fat_g":number,"summary":string}

Requirements:
- calories/macros are for the ENTIRE meal shown/described, never per 100 g unless explicitly requested.
- description: maximum 10 words.
- summary: 1-3 short sentences mentioning the main portion assumptions and uncertainty where relevant.
- All text values must be in ${langName}.
- Never put comments, markdown, code fences, units inside numeric fields, or extra keys.`;

    const parts:any[]=[];
    if(imageData){
      const parsed=splitDataUrl(imageData);
      if(parsed)parts.push({inline_data:{mime_type:parsed.mediaType,data:parsed.data}});
    }
    parts.push({text:`User description/correction: ${description||"(sem descrição / sans description)"}`});

    const p=await analyzeWithGemini(system,parts);
    const calories=Math.round(num(p.calories)??0);
    const protein=num(p.protein_g)??0;
    const carbs=num(p.carbs_g)??0;
    const fat=num(p.fat_g)??0;

    if(calories<=0 && protein<=0 && carbs<=0 && fat<=0){
      throw new Error(lang==="fr"?"L'analyse nutritionnelle n'a pas produit de valeurs utilisables.":"A análise nutricional não produziu valores utilizáveis.");
    }

    return json({
      description:String(p.description||description||(lang==="fr"?"Repas":"Refeição")).slice(0,120),
      calories,
      protein_g:Math.round(protein*10)/10,
      carbs_g:Math.round(carbs*10)/10,
      fat_g:Math.round(fat*10)/10,
      summary:String(p.summary||"")
    });
  }catch(e){
    return json({error:e?.message||String(e)},500);
  }
});