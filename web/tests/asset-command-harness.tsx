import React from "react";
import { createRoot } from "react-dom/client";
import { useAssetStore, hydrateAssets } from "@/stores/use-asset-store";
import { useBackendStore } from "@/stores/use-backend-store";
useBackendStore.setState({connected:true});
function App(){
 const assets=useAssetStore(s=>s.assets);
 const folders=useAssetStore(s=>s.folders);
 const [result,setResult]=React.useState("");
 const act=(fn:()=>Promise<unknown>)=>void fn().then(()=>setResult("ok")).catch(e=>setResult(String(e.message)));
 return <><button onClick={()=>act(hydrateAssets)}>Refresh</button>
 <button onClick={()=>act(()=>useAssetStore.getState().updateAsset("a",{title:"edited"}))}>Edit A</button>
 <button onClick={()=>act(()=>useAssetStore.getState().removeAsset("a"))}>Delete A</button>
 <button onClick={()=>act(()=>useAssetStore.getState().addFolder("New"))}>Add folder</button>
 <button onClick={()=>act(()=>useAssetStore.getState().removeFolder("f"))}>Remove folder</button>
 <output data-testid="result">{result}</output><ul>{assets.map(a=><li key={a.id} data-testid={a.id}>{a.title}</li>)}</ul>
 <ul>{folders.map(f=><li key={f.id} data-testid={f.id}>{f.name}</li>)}</ul></>;
}
createRoot(document.getElementById("root")!).render(<App/>);
