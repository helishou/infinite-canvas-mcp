import express from "express";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { BackendEventBus } from "../events.js";
import { registerAssetLibraryHttpRoutes } from "../server/asset-library-http-routes.js";

// Real second connection and HTTP route. The test controls only the timing of
// the existing unlocked preflight; all reads, writes and receipts are real.
const db = new BackendDatabase(process.argv[2]);
let watch = "";
const original = db.getAssetRecord.bind(db);
db.getAssetRecord = (id:string) => {
    const result = original(id);
    if (id === watch) {
        watch = "";
        process.send?.({preflight:id});
    }
    return result;
};
process.on("message", (message:{watchId:string}) => {
    watch = message.watchId;
    process.send?.({armed:watch});
});
const app = express();
app.use(express.json());
registerAssetLibraryHttpRoutes(app,{db,stores:createStores(db),events:new BackendEventBus()});
const server = app.listen(0,"127.0.0.1",()=>process.send?.({port:(server.address() as {port:number}).port}));
process.on("disconnect",()=>{server.close(); db.close();});
