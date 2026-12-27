# PairCode

[Open PairCode](https://pairr-code.vercel.app/) · [Room events](Backend/Server.js) · [Execution service](Backend/src/Services/executeServices.js)

PairCode lets developers edit and run a program together in a shared browser room. Join the same room in two browsers to see edits, language changes and typing indicators on both screens.

## How a session works

| Action | What the application does |
| --- | --- |
| Sign in | Express handles authentication. Socket.IO verifies the JWT during the handshake and looks up the user in MongoDB. |
| Join | The server manages room membership and presence. The owner can remove participants. |
| Edit | The React client uses Monaco. Socket.IO carries code and language changes between participants. |
| Run | The backend maps the selected language to a Judge0 language ID and submits the source and custom input. |

The [execution service](Backend/src/Services/executeServices.js) caches the language list for an hour. It supports JavaScript, TypeScript, Python, Java, C++, C and Go. Execution depends on the public Judge0 service. Use sample code and keep sensitive data out of submissions.

## Run locally

Use Node.js 22.12+ and a running MongoDB instance. Prepare both environments and generate a local signing secret.

```sh
git clone https://github.com/tanixxq/PAIRR-CODE.git
cd PAIRR-CODE
cp Backend/.env.example Backend/.env
cp Frontend/.env.example Frontend/.env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Paste the generated value into `JWT_SECRET` in `Backend/.env`. Adjust `MONGO_URI` if using a hosted database. The API URL includes `/api` and the Socket.IO URL uses the server origin.

Start the API from the repository root.

```sh
cd Backend
npm ci
node -r dotenv/config Server.js
```

In a second terminal at the repository root, start the client.

```sh
cd Frontend
npm ci
npm run dev
```

Open [the client](http://localhost:5173) and check [the API status](http://localhost:3000/).

## Manual verification

1. Sign in with separate accounts in two browser profiles. Create a room in one and join it in the other.
2. Type in the editor and change languages. Check that both screens show the same content and language.
3. Select Python and run `print(input())` with `hello` as input. Expect `hello` in the output when Judge0 is available.
4. Disconnect one participant and check the remaining participant’s presence list.

Run `npm run build` in `Frontend` to check the production bundle.
