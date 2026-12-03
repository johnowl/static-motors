# What is a bitmap?

## Storing a user's permissions with one bit each, and checking them with a single AND

<!-- Medium: cover image img/bitmap-cover.png (1600×900). Tags: Data Structures, JavaScript, Programming, Software Engineering, Performance. -->

Almost every system has to answer the same question on every request: can this user do this? Can they publish a post? Delete another user? See the invoices? A common way to store this is a list of permissions per user, or a table in the database. But there is a much more compact and faster way: a **bitmap**.

In this article we'll see what a bitmap is, using a user's permissions as the example: how to store them, combine roles, check if an action is allowed and revoke a permission, all with bit operations. Then we'll see how a bitmap looks in memory, a complete implementation in JavaScript, where else bitmaps are used and what their limitations are.

## The permissions in our example

Let's imagine a blog system with 16 permissions, each one with a number from 0 to 15:

```
 0  view the dashboard        8  view users
 1  read posts                9  invite users
 2  write posts              10  edit users
 3  edit posts               11  delete users
 4  delete posts             12  view invoices
 5  publish                  13  pay invoices
 6  comment                  14  view reports
 7  moderate comments        15  export reports
```

## One bit per permission

A bitmap represents a set of integers using **one bit for each possible number**. The bit at position `n` is 1 if the number `n` is in the set, and 0 if it isn't.

Look at Carla's permissions: read posts (1), comment (6), view users (8), view invoices (12) and view reports (14). As a bitmap, that's 16 bits, with bits 1, 6, 8, 12 and 14 turned on:

![At the top, Carla's permissions: 1, 6, 8, 12 and 14. Below, a bitmap with 16 positions, from 0 to 15, with the bit on at positions 1, 6, 8, 12 and 14 and off everywhere else.](img/bitmap-set.png)

Notice that the bitmap doesn't store the permission numbers. The number is the position of the bit. So, to know if Carla can see the invoices, you don't search a list: you just look at bit 12. And all of Carla's permissions fit in 2 bytes.

## Combining roles with OR

Instead of granting permissions one by one, systems usually group them into roles. In our blog, the **editor** role has permissions 1 to 6 (read, write, edit, delete, publish and comment), and the **moderator** role has read posts (1), comment (6), moderate comments (7) and view users (8).

Ana has both roles. Her permissions are the **union** of the two sets, which in bits is an `OR`: the bit is on where either of the two is on.

![Three rows of 16 bits, one column per permission, from 0 to 15. The editor row has bits on for permissions 1 to 6. The moderator row has bits on for permissions 1, 6, 7 and 8. The OR row, which is Ana's permissions, has bits on for permissions 1 to 8.](img/bitmap-operations.png)

A new role is just one more `OR`. And the permissions that appear in both roles, like read posts, are not counted twice: the bit was already on.

## Checking a permission with AND

Now Ana tries to delete a user. This action requires two permissions: view users (8) and delete users (11). To check it, we do an `AND` between Ana's permissions and the required ones: the bit is on only where both are on.

![Three rows of 16 bits. The Ana row has bits on for permissions 1 to 8. The required row has bits on for permissions 8 and 11. The AND row has only bit 8 on; permission 11 is marked in red as the missing one.](img/bitmap-checking.png)

The action is allowed if the result of the `AND` is **equal** to the required permissions, which means none of them was left out. Here the result has only permission 8: 11 is missing, so Ana can't delete users. To publish a post, which requires write posts (2) and publish (5), the `AND` returns exactly 2 and 5, and the action is allowed.

Notice that the check costs the same for one permission or for ten: it's a single `AND` and a comparison.

## Other operations

The other set operations also become bit operations:

- **revoking** a permission is a difference, an `AND NOT`: removing "delete posts" from Ana is `ana AND NOT {4}`, which turns off only bit 4;
- **what changed** between two versions of the permissions is an `XOR`: the bit is on where the two are different, great for an audit log;
- **how many** permissions a user has is just counting the bits that are on, an operation so common that it has its own name: `popcount` (from *population count*).

## How a bitmap looks in memory

A computer doesn't work with loose bits, but with words of 32 or 64 bits. That's why a bitmap is stored as a sequence of integers, each one carrying 32 bits of the set. In JavaScript, the natural structure for this is a `Uint32Array`.

With 16 permissions, everything fits in a single word: Ana's permissions, 1 to 8, are the number 510. But if the system grows to 64 permissions, we need two words: the first one stores permissions 0 to 31, and the second one 32 to 63. To find the bit of a permission `n`, we split it in two parts:

- `n >>> 5`, which is dividing by 32, gives **which word**;
- `n & 31`, which is the remainder of the division by 32, gives **which bit** inside it.

Look at permission 37: `37 >>> 5` is 1 and `37 & 31` is 5, so it's bit 5 of word 1, because 37 = 32 + 5. Inside each word, bits are numbered from right to left, from 0 to 31:

![Two 32-bit words, words[0] with permissions 0 to 31 and words[1] with permissions 32 to 63, with bits numbered from 31 to 0 from left to right. In words[0], bits 1 to 8 are on. In words[1], bit 5 is highlighted in orange and represents permission 37.](img/bitmap-words.png)

Using `>>>` and `&` instead of division and remainder is not just a preference: they are one-cycle operations for the processor, and that's why we divide by 32, a power of 2.

## The code

This is a complete bitmap implementation in JavaScript, with the operations we saw:

```js
class Bitmap {
  constructor(size) {
    this.size = size;
    this.words = new Uint32Array(Math.ceil(size / 32)); // 32 bits per word
  }

  static of(size, numbers) {
    const b = new Bitmap(size);
    for (const n of numbers) b.add(n);
    return b;
  }

  add(n) {
    this.words[n >>> 5] |= 1 << (n & 31); // turns bit n on
  }

  has(n) {
    return (this.words[n >>> 5] & (1 << (n & 31))) !== 0;
  }

  or(other) {
    const out = new Bitmap(this.size);
    for (let i = 0; i < this.words.length; i++) out.words[i] = this.words[i] | other.words[i];
    return out;
  }

  and(other) {
    const out = new Bitmap(this.size);
    for (let i = 0; i < this.words.length; i++) out.words[i] = this.words[i] & other.words[i];
    return out;
  }

  andNot(other) {
    const out = new Bitmap(this.size);
    for (let i = 0; i < this.words.length; i++) out.words[i] = this.words[i] & ~other.words[i];
    return out;
  }

  /** Are all the bits of `other` on here? */
  hasAll(other) {
    for (let i = 0; i < this.words.length; i++) {
      if ((this.words[i] & other.words[i]) !== other.words[i]) return false;
    }
    return true;
  }

  count() {
    let total = 0;
    for (let w of this.words) {
      while (w !== 0) {
        w &= w - 1; // turns off the rightmost bit that is on
        total++;
      }
    }
    return total;
  }

  toArray() {
    const out = [];
    for (let n = 0; n < this.size; n++) if (this.has(n)) out.push(n);
    return out;
  }
}
```

Some details:

- `1 << (n & 31)` creates a number with only bit `n & 31` on. With `|=` that bit is turned on in the word, without touching the others; with `&`, the result is only different from zero if the bit was already on;
- `hasAll` is the permission check we saw: the `AND` with the required permissions has to return the required permissions themselves;
- `or`, `and` and `andNot` combine **32 permissions at once**, one word at a time;
- `count` uses a classic trick: `w & (w - 1)` turns off the rightmost bit that is on, so the loop runs once per bit that is on, and not 32 times per word. Many languages have a dedicated instruction for this, but JavaScript doesn't.

And our example:

```js
// the 16 permissions from the list: the value is the position of the bit
const P = {
  VIEW_DASHBOARD: 0,
  READ_POSTS: 1,
  WRITE_POSTS: 2,
  EDIT_POSTS: 3,
  DELETE_POSTS: 4,
  PUBLISH: 5,
  COMMENT: 6,
  MODERATE_COMMENTS: 7,
  VIEW_USERS: 8,
  INVITE_USERS: 9,
  EDIT_USERS: 10,
  DELETE_USERS: 11,
  VIEW_INVOICES: 12,
  PAY_INVOICES: 13,
  VIEW_REPORTS: 14,
  EXPORT_REPORTS: 15,
};

const editor = Bitmap.of(16, [P.READ_POSTS, P.WRITE_POSTS, P.EDIT_POSTS, P.DELETE_POSTS, P.PUBLISH, P.COMMENT]);
const moderator = Bitmap.of(16, [P.READ_POSTS, P.COMMENT, P.MODERATE_COMMENTS, P.VIEW_USERS]);
const ana = editor.or(moderator); // [1, 2, 3, 4, 5, 6, 7, 8]

const publishPost = Bitmap.of(16, [P.WRITE_POSTS, P.PUBLISH]);
const deleteUser = Bitmap.of(16, [P.VIEW_USERS, P.DELETE_USERS]);

ana.hasAll(publishPost); // true
ana.hasAll(deleteUser);  // false: the AND returns only [8]

const withoutDeletePosts = ana.andNot(Bitmap.of(16, [P.DELETE_POSTS]));
withoutDeletePosts.count(); // 7
```

Pretty simple, right?

## Where else bitmaps are used

Unix file permissions are the best-known example: the `755` in `chmod` is three groups of 3 bits (read, write, execute) for the owner, the group and everyone else. But bitmaps are in many other places:

- **Redis**: the `SETBIT` and `BITCOUNT` commands are widely used to count daily active users, with one bitmap per day and one bit per user;
- **databases**: Oracle has bitmap indexes, great for columns with few distinct values, and PostgreSQL builds bitmaps during a query to combine more than one index (the `BitmapAnd` and `Bitmap Heap Scan` steps you see in `EXPLAIN`);
- **file systems**: Linux's ext4 keeps track of which disk blocks are free in bitmaps;
- **operating systems**: Linux uses bit masks to say which processors a program can run on;
- **Bloom filters**: the structure that answers "definitely not here" or "maybe here" using a bitmap and a few hash functions.

## The limitations

For permissions, a bitmap is almost perfect: few numbers, lots of checks. The limitation shows up when the set holds large and sparse numbers: **the size of a bitmap depends on the largest possible number, not on how many numbers the set has**.

Now imagine the question the other way around: which users have the permission to delete users? With 1 million users, that bitmap would have 1 million bits, 125,000 bytes, even if only 3 admins have the permission. Almost every bit would be zero.

Other limitations:

- the numbers must be small, non-negative integers. Large ids, like UUIDs, must be mapped to 0, 1, 2... first;
- listing the numbers in the set means going through every word, even if the set has only a few numbers.

To solve the space problem there are **compressed bitmaps**, which store runs of zeros in a compact way and keep the operations fast. The most used one today is the Roaring bitmap, the subject of the next article.

## Conclusion

As we saw, a bitmap represents a set of integers with one bit per number, and with that, combining roles, checking permissions, revoking and counting become bit operations that the processor does 32 or 64 at a time. The advantage is speed and simplicity: the complete implementation fits in a few dozen lines, and a permission check is one `AND` and one comparison. The disadvantage is the space when the numbers are large and the set is sparse, which is the problem compressed bitmaps solve.

I hope it helps you. If you have questions or suggestions, leave a comment below. Happy coding!
