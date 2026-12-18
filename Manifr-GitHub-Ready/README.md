# MANIFER Operations

MANIFER's web app for stock, sales, returns, and money. It uses Firebase Authentication and Cloud Firestore.

## Run locally

```sh
npm install
npm run dev
```

`npm run build` checks the code and makes the website files in `dist/`.

## Firebase setup

The Firebase web app settings are in your local `.env.local` file. They are used by the website and are not private keys.

1. In Firebase Console, open **Authentication → Sign-in method** and turn on **Email/Password**.
2. Create a **Cloud Firestore** database.
3. Open Firestore **Rules**, paste the contents of `firestore.rules`, and publish them. Signed-in team members can read the records they need. The website cannot write stock or money records directly.
4. In **Authentication → Users**, add the first Boss account with an email and password.
5. Copy that account's UID. In Firestore, add a document to the `users` collection using the UID as the document ID. Add these fields:
   - `fullName` — text, for example `MANIFER Boss`
   - `role` — text: `boss`
   - `department` — text, for example `Management`
6. In Firebase **Project settings → Service accounts**, create a private service account key. Add the six `VITE_FIREBASE_...` web settings to Vercel's environment settings. Add the service account fields from a newly created key to Vercel's server environment settings using the `FIREBASE_...` names shown in `.env.example`. For local work, add them to `.env.local` with those same names. Do not start a private key name with `VITE_`, share the key, or put it in website code.
7. Restart the local app. Sign in with the first Boss account. MANIFER will add its seven starter products if the products list is empty.

The Admin service account is needed for protected stock, payment, and account actions. Keep it private. Vercel runs `api/manifer.ts` as the server endpoint. Local Vite development uses the same endpoint.

## Deploy on Vercel

1. Push this project to a Git provider you control and import that repository into your Vercel account. Set the project root to the repository root.
2. The included `vercel.json` selects Vite, runs `npm run build`, and serves `dist`. Vercel deploys `api/manifer.ts` as the `/api/manifer` Node.js Function.
3. Before deploying, add these environment variables in **Project Settings → Environment Variables**:
   - Browser settings: `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, and `VITE_FIREBASE_APP_ID`.
   - Server credentials: either `FIREBASE_SERVICE_ACCOUNT_JSON`, or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY`. Keep these server-only; never prefix them with `VITE_`.
   - Configure the variables for the Production environment, and for Preview if preview deployments should connect to Firebase.
4. Generate a new Firebase service-account key for deployment. Do not reuse a key previously shared in chat. `.env.local` is excluded from Git and Vercel uploads.
5. Add the deployed production domain to Firebase Authentication's **Authorized domains**, and confirm `firestore.rules` are published.
6. Deploy or redeploy after setting the variables. Verify sign-in and a protected write from the deployed site.

## Web app settings

The Firebase web app settings use these names in `.env.local`:

```env
VITE_FIREBASE_API_KEY=your_web_api_key
VITE_FIREBASE_AUTH_DOMAIN=your_project_id.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your_project_id
VITE_FIREBASE_STORAGE_BUCKET=your_project_id.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
VITE_FIREBASE_APP_ID=your_web_app_id
```

These are public app settings. The Admin service account fields in `.env.example` are private and must never use a `VITE_` name.

## Roles and responsibilities

| Role | Responsibilities and access |
|---|---|
| Boss | View stock, exit slips, cash records, reports, low-stock warnings, items due back, and unpaid bills. Only the Boss can add users and choose roles. |
| Storekeeper | Add products and upload stock files. Receive stock, set prices, make exit slips, record returns, and enter payments. |
| Production Lead | Manage production work, check stock, and make exit slips for production jobs. Cannot add users or choose roles. |
| Sales | Check stock and prices. Make customer exit slips, record deposits, and enter later payments. |

Only Boss and Storekeeper can see cash records. Sales and Storekeeper can enter customer payments. Only Storekeeper can receive stock and record returns. Boss approval for large stock changes and cancelled slips is not yet in the app.

Boss and Storekeeper get a low-stock alert with each product's remaining amount and low-stock level. Stock alerts update when product stock changes. Enable sound to start a repeating alarm; it continues until **Stop alarm** or **Disable sound** is selected, even if the notification panel is closed. The sound preference is saved and the app attempts to resume it on the next visit. Browsers may block sound until a user clicks **Start alarm**. Inventory filters include stock status, category, and search, with **Clear filters** to reset them.

Internal production requests can be created even when there is not enough stock. Such a request is marked **Pending stock** and does not deduct inventory. Select **Send via WhatsApp** on an Internal Production request row in **Stock Out** (including the **Internal Production** tab). The editable message includes the request number, department, materials, requested quantity, and date; pending stock requests also include available stock and the shortage. The recipient defaults to `0789899540`; local Rwandan numbers are converted to the international format WhatsApp requires. WhatsApp opens with the message ready for the user to review and send.

## Demo

Choose one of four **demo users** on the sign-in screen: Boss, Storekeeper, Production Lead, or Sales. The demo uses made-up stock and sales. It does not save changes or create real accounts. A sample **Pending stock** request is available to preview the WhatsApp message; demo mode will not open WhatsApp. Exit the demo to return to sign-in.

## Firestore data

| Collection | Main fields |
|---|---|
| `users` | `fullName`, `role` (`boss`, `storekeeper`, `production`, `sales`), `department` |
| `products` | `sku`, `name`, `category`, `unit`, `currentQty`, `minThreshold`, `costPrice`, `sellingPrice` |
| `vouchers` | `number`, `type`, `status`, `departmentOrClient`, `demandeurName`, `totalAmount`, `advancePaid`, `balanceDue`, `createdBy`, `createdAt` |
| `voucher_items` | `voucherId`, `productId`, `qtyRequested`, `qtyReturned`, `unitPrice`, `lineTotal`, `isReturnable` |
| `cash_and_audit_ledger` | `voucherId`, `entryType`, `amount`, `qtyChange`, `reason`, `recordedBy`, `createdAt` |

Exit slip creation, stock changes, returns, and payments use server-side Firestore transactions. The server checks the signed-in user's role before it saves changes.

## Stock files

Upload a CSV file with headings such as `name`, `sku`, `category`, `unit`, `current_qty`, `min_threshold`, `cost_price`, and `selling_price`. Each product needs a name and a product code. Stock changes from an import are added to the audit ledger.

## Supabase data

The app no longer connects to Supabase. Removing the app connection does not delete your Supabase project or its records. MANIFER does not copy old Supabase records into Firebase automatically. Export any data you need before leaving Supabase; the app can import product stock from CSV, but old exit slips and cash records need a separate migration.
