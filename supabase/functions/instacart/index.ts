// Instacart: turns a Saucebox grocery list into an Instacart shopping-list page (the shopper picks the store there).
// Deploy:  supabase functions deploy instacart
// Secrets: supabase secrets set INSTACART_API_KEY=… [INSTACART_ENV=development] [INSTACART_LINKBACK_URL=https://…]
import { createInstacartHandler } from '../_shared/stores.mjs';
Deno.serve(createInstacartHandler({ env: Deno.env.toObject(), fetch }));
