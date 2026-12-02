O que é um bitmap
=================

02 Dec 2026

Introdução
----------

Quase todo sistema precisa responder, a cada requisição, se um usuário pode fazer alguma coisa: pode publicar um post? Pode apagar outro usuário? Pode ver as faturas? Uma forma comum de guardar isso é uma lista de permissões por usuário, ou uma tabela no banco de dados. Mas existe uma forma bem mais compacta e rápida: um **bitmap**.

Neste artigo vamos ver o que é um bitmap usando como exemplo as permissões de um usuário: como guardar as permissões, combinar papéis, checar se uma ação é permitida e revogar uma permissão, tudo com operações de bits. Depois vamos ver como o bitmap fica na memória, uma implementação completa em JavaScript, onde mais ele é usado e quais são as suas limitações.

As permissões do nosso exemplo
------------------------------

Vamos imaginar um sistema de blog com 16 permissões, cada uma com um número de 0 a 15:

| Número | Permissão | Número | Permissão |
|---|---|---|---|
| 0 | ver o painel | 8 | ver usuários |
| 1 | ler posts | 9 | convidar usuários |
| 2 | escrever posts | 10 | editar usuários |
| 3 | editar posts | 11 | apagar usuários |
| 4 | apagar posts | 12 | ver faturas |
| 5 | publicar | 13 | pagar faturas |
| 6 | comentar | 14 | ver relatórios |
| 7 | moderar comentários | 15 | exportar relatórios |

Um bit por permissão
--------------------

Um bitmap representa um conjunto de números inteiros usando **um bit para cada número possível**. O bit na posição `n` vale 1 se o número `n` está no conjunto, e 0 se não está.

Veja as permissões da Carla: ler posts (1), comentar (6), ver usuários (8), ver faturas (12) e ver relatórios (14). Como bitmap, são 16 bits, com os bits 1, 6, 8, 12 e 14 ligados:

![À esquerda, as permissões da Carla: 1, 6, 8, 12 e 14. À direita, um bitmap de 16 posições, de 0 a 15, com o bit ligado nas posições 1, 6, 8, 12 e 14 e desligado nas outras.](img/bm0-conjunto.png)

Repare que o bitmap não guarda os números das permissões. O número é a posição do bit. Por isso, saber se a Carla pode ver as faturas não exige procurar nada em uma lista: basta olhar o bit da posição 12. E as 16 permissões da Carla cabem em 2 bytes.

Combinando papéis com OR
------------------------

Em vez de dar permissões uma a uma, sistemas costumam agrupá-las em papéis. No nosso blog, o papel **editor** tem as permissões de 1 a 6 (ler, escrever, editar, apagar, publicar e comentar), e o papel **moderador** tem ler posts (1), comentar (6), moderar comentários (7) e ver usuários (8).

A Ana tem os dois papéis. As permissões dela são a **união** dos dois conjuntos, que em bits é um `OR`: o bit fica ligado onde qualquer um dos dois está ligado.

![Três linhas de 16 bits, uma coluna por permissão, de 0 a 15. A linha editor tem bits ligados nas permissões 1 a 6. A linha moderador tem bits ligados nas permissões 1, 6, 7 e 8. A linha OR, que são as permissões da Ana, tem bits ligados nas permissões de 1 a 8.](img/bm0-operacoes.png)

Com um papel novo, basta mais um `OR`. E as permissões que aparecem nos dois papéis, como ler posts, não são contadas duas vezes: o bit já estava ligado.

Checando uma permissão com AND
------------------------------

Agora a Ana tenta apagar um usuário. Essa ação exige duas permissões: ver usuários (8) e apagar usuários (11). Para checar, fazemos um `AND` entre as permissões da Ana e as exigidas: o bit fica ligado só onde os dois estão ligados.

![Três linhas de 16 bits. A linha Ana tem bits ligados nas permissões de 1 a 8. A linha exigidas tem bits ligados nas permissões 8 e 11. A linha AND tem só o bit 8 ligado; a permissão 11 está marcada em vermelho como a que falta.](img/bm0-checagem.png)

A ação é permitida se o resultado do `AND` for **igual** às permissões exigidas, ou seja, se nenhuma exigida ficou de fora. Aqui o resultado tem só a permissão 8: falta a 11, então a Ana não pode apagar usuários. Já para publicar um post, que exige escrever posts (2) e publicar (5), o `AND` devolve exatamente o 2 e o 5, e a ação é permitida.

Repare que a checagem custa o mesmo para uma permissão ou para dez: é um único `AND` e uma comparação.

Outras operações
----------------

As outras operações de conjunto também viram operações de bits:

- **revogar** uma permissão é uma diferença, um `AND NOT`: tirar "apagar posts" da Ana é fazer `ana AND NOT {4}`, que desliga só o bit 4;
- **o que mudou** entre duas versões das permissões é um `XOR`: o bit fica ligado onde as duas são diferentes, ótimo para um log de auditoria;
- **quantas** permissões um usuário tem é só contar os bits ligados, uma operação tão comum que tem nome próprio: `popcount` (de *population count*).

Como o bitmap fica na memória
-----------------------------

Um computador não trabalha com bits soltos, e sim com palavras de 32 ou 64 bits. Por isso um bitmap é guardado como uma sequência de números inteiros, cada um carregando 32 bits do conjunto. Em JavaScript, a estrutura natural para isso é um `Uint32Array`.

Com 16 permissões, tudo cabe em uma palavra só: as permissões da Ana, de 1 a 8, são o número 510. Mas se o sistema crescer para 64 permissões, precisamos de duas palavras: a primeira guarda as permissões de 0 a 31, e a segunda as de 32 a 63. Para achar o bit de uma permissão `n`, dividimos em duas partes:

- `n >>> 5`, que é dividir por 32, dá **qual palavra**;
- `n & 31`, que é o resto da divisão por 32, dá **qual bit** dentro dela.

Veja a permissão 37: `37 >>> 5` dá 1 e `37 & 31` dá 5, então ela é o bit 5 da palavra 1, porque 37 = 32 + 5. Dentro de cada palavra, os bits são numerados da direita para a esquerda, do 0 ao 31:

![Duas palavras de 32 bits, words[0] com as permissões de 0 a 31 e words[1] com as permissões de 32 a 63, com os bits numerados de 31 a 0 da esquerda para a direita. Na words[0], os bits de 1 a 8 estão ligados. Na words[1], o bit 5 está destacado em laranja e representa a permissão 37.](img/bm0-palavras.png)

Usar `>>>` e `&` em vez de divisão e resto não é só preferência: são operações de um ciclo do processador, e é por isso que dividimos por 32, uma potência de 2.

O código
--------

Veja uma implementação completa de um bitmap em JavaScript, com as operações que vimos:

```js
class Bitmap {
  constructor(size) {
    this.size = size;
    this.words = new Uint32Array(Math.ceil(size / 32)); // 32 bits por palavra
  }

  static of(size, numbers) {
    const b = new Bitmap(size);
    for (const n of numbers) b.add(n);
    return b;
  }

  add(n) {
    this.words[n >>> 5] |= 1 << (n & 31); // liga o bit n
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

  /** Todos os bits de `other` estão ligados aqui? */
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
        w &= w - 1; // apaga o bit ligado mais à direita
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

Alguns detalhes:

- `1 << (n & 31)` cria um número com só o bit `n & 31` ligado. Com `|=` esse bit é ligado na palavra, sem mexer nos outros; com `&`, o resultado só é diferente de zero se o bit já estava ligado;
- o `hasAll` é a checagem de permissão que vimos: o `AND` com as exigidas precisa devolver as próprias exigidas;
- o `or`, o `and` e o `andNot` combinam **32 permissões de uma vez**, uma palavra por vez;
- o `count` usa um truque clássico: `w & (w - 1)` apaga o bit ligado mais à direita, então o laço roda uma vez por bit ligado, e não 32 vezes por palavra. Muitas linguagens têm uma instrução própria para isso, mas o JavaScript não tem.

E o nosso exemplo:

```js
// as 16 permissões da tabela: o valor é a posição do bit
const P = {
  VER_PAINEL: 0,
  LER_POSTS: 1,
  ESCREVER_POSTS: 2,
  EDITAR_POSTS: 3,
  APAGAR_POSTS: 4,
  PUBLICAR: 5,
  COMENTAR: 6,
  MODERAR_COMENTARIOS: 7,
  VER_USUARIOS: 8,
  CONVIDAR_USUARIOS: 9,
  EDITAR_USUARIOS: 10,
  APAGAR_USUARIOS: 11,
  VER_FATURAS: 12,
  PAGAR_FATURAS: 13,
  VER_RELATORIOS: 14,
  EXPORTAR_RELATORIOS: 15,
};

const editor = Bitmap.of(16, [P.LER_POSTS, P.ESCREVER_POSTS, P.EDITAR_POSTS, P.APAGAR_POSTS, P.PUBLICAR, P.COMENTAR]);
const moderador = Bitmap.of(16, [P.LER_POSTS, P.COMENTAR, P.MODERAR_COMENTARIOS, P.VER_USUARIOS]);
const ana = editor.or(moderador); // [1, 2, 3, 4, 5, 6, 7, 8]

const publicarPost = Bitmap.of(16, [P.ESCREVER_POSTS, P.PUBLICAR]);
const apagarUsuario = Bitmap.of(16, [P.VER_USUARIOS, P.APAGAR_USUARIOS]);

ana.hasAll(publicarPost);  // true
ana.hasAll(apagarUsuario); // false: o AND devolve só [8]

const semApagarPosts = ana.andNot(Bitmap.of(16, [P.APAGAR_POSTS]));
semApagarPosts.count();    // 7
```

Onde mais os bitmaps são usados
-------------------------------

As permissões de arquivos do Unix são o exemplo mais conhecido: o `755` do `chmod` são três grupos de 3 bits (ler, escrever, executar) para o dono, o grupo e os outros. Mas bitmaps estão em muitos outros lugares:

- **Redis**: os comandos `SETBIT` e `BITCOUNT` são muito usados para contar usuários ativos por dia, com um bitmap por dia e um bit por usuário;
- **bancos de dados**: o Oracle tem índices bitmap, ótimos para colunas com poucos valores diferentes, e o PostgreSQL monta bitmaps durante a consulta para combinar mais de um índice (os passos `BitmapAnd` e `Bitmap Heap Scan` que aparecem no `EXPLAIN`);
- **sistemas de arquivos**: o ext4, do Linux, guarda em bitmaps quais blocos do disco estão livres;
- **sistemas operacionais**: o Linux usa máscaras de bits para dizer em quais processadores um programa pode rodar;
- **Bloom filters**: a estrutura que responde "com certeza não está" ou "talvez esteja" usando um bitmap e algumas funções de hash.

As limitações
-------------

Para permissões, o bitmap é quase perfeito: poucos números, muitas checagens. A limitação aparece quando o conjunto é de números grandes e esparsos: **o tamanho do bitmap depende do maior número possível, e não de quantos números o conjunto tem**.

Imagine agora a pergunta ao contrário: quais usuários têm a permissão de apagar usuários? Com 1 milhão de usuários, esse bitmap teria 1 milhão de bits, 125.000 bytes, mesmo que só 3 administradores tenham a permissão. Quase todos os bits seriam zero.

Outras limitações:

- os números precisam ser inteiros pequenos e não negativos. Ids grandes, como UUIDs, precisam ser mapeados antes para 0, 1, 2...;
- listar os números do conjunto exige percorrer todas as palavras, mesmo que o conjunto tenha poucos números.

Para resolver o problema do espaço existem os **bitmaps comprimidos**, que guardam sequências de zeros de forma compacta e mantêm as operações rápidas. O mais usado hoje é o Roaring bitmap, assunto do próximo artigo.

Conclusão
---------

Como vimos, um bitmap representa um conjunto de inteiros com um bit por número, e com isso combinar papéis, checar permissões, revogar e contar viram operações de bits que o processador faz 32 ou 64 de uma vez. A vantagem é a velocidade e a simplicidade: a implementação completa cabe em poucas dezenas de linhas, e uma checagem de permissão é um `AND` e uma comparação. A desvantagem é o espaço quando os números são grandes e o conjunto é esparso, que é o problema que os bitmaps comprimidos resolvem.

Caso tenha dúvidas ou sugestões, utilize a caixa de comentários abaixo ou entre em contato pelo twitter em @john_owl
