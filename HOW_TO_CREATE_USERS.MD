# How to create users

There are three kinds of login. Customers need none.

| Role | Created by | How |
| --- | --- | --- |
| Admin | Whoever runs the server | A command |
| Staff | Admin | **Users** screen |
| Kitchen | Admin | **Users** screen |

Staff and kitchen logins have exactly the same screens. The two names only make the records clearer.

- Username: 3 to 30 letters, numbers, dots, dashes or underscores.
- Password: at least 10 characters.
- Give each person their own login, so the records show who did what.

## Admin

Create this one first, on the computer that runs the app, in the project folder:

```powershell
npm run staff -- admin admin
```

The first `admin` is the username (choose any). The second is the role and must be `admin`.
Type the password twice; it is not shown while you type. Then log in, open **Account**, tap
**Create codes**, and keep the recovery codes offline. Each one resets a forgotten password once.

To also require a 6-digit code from an authenticator app, run this instead and type the key it
shows into the app:

```powershell
node --env-file-if-exists=.env scripts/create-staff.js admin admin --2fa
```

## Staff and kitchen

1. Log in as the admin and open **Users**.
2. Enter a **Username** and a **Temporary password**.
3. Choose **Staff** or **Kitchen** and tap **Add user**.
4. Give both to the person. At the first login they choose their own password.

## Later changes

| Need | What to do |
| --- | --- |
| Change your own password | **Account** tab |
| Staff or kitchen forgot it | Admin opens **Users** and taps **Reset password** |
| Someone leaves | Admin opens **Users** and taps **Remove**. They are logged out at once |
| Change someone's role | Remove the login, then add it again |
| Admin forgot it | **Forgot your password?** on the login screen, with a recovery code |
| No recovery code left | Run the admin command again with the same username |

Five wrong passwords lock that login for 15 minutes.

## Test logins (your own computer only)

```powershell
node --env-file=data/dev.env scripts/dev-logins.js
```

This creates `dev-admin`, `dev-staff` and `dev-kitchen` in the test database and writes their
passwords to `data/dev-logins.txt`. It refuses to run in production.
