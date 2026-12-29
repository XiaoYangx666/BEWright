import { defineBuilding, minecraftBlock, Structure } from 'bewright';

const slate = 'deepslate_tiles', dark = 'polished_deepslate', rock = 'stone_bricks';
const trim = 'polished_andesite', white = 'white_concrete', jade = 'dark_prismarine';
const red = 'red_concrete', ochre = 'red_terracotta', wood = 'dark_oak_planks';
const floor = 'spruce_planks', gold = 'gold_block', lamp = 'sea_lantern', amber = 'glowstone';
const sides = [-1, 1];

export default defineBuilding({
  id: 'vermilion-citadel', name: '绯云城', editions: ['bedrock', 'java'],
  bounds: { min: [0, 0, 0], max: [95, 64, 95] }, spawn: [47, 1, 93],
  views: [{name: 'skyline', view: 'iso'}, {name: 'south', view: 'front'}, {name: 'gardens', view: 'top'}],
  build() {
    const w = new Structure();
    const palette = new Map<string, ReturnType<typeof minecraftBlock>>();
    function block(m: string) {
      if (!palette.has(m)) palette.set(m, minecraftBlock(m));
      return palette.get(m)!;
    }
    // X is measured from the processional axis. Endpoints are inclusive.
    function box(x: number, y: number, z: number, u: number, v: number, t: number, m: string) {
      w.fill({ min: [x+47,y,z], max: [u+48,v+1,t+1] }, block(m));
    }
    const p = (x:number,y:number,z:number,m:string) => w.set(x+47,y,z,block(m));
    const stair = (x:number,y:number,z:number,m:string,dir=3) =>
      w.set(x+47,y,z,minecraftBlock(m,{weirdo_direction:dir, upside_down_bit:false}));
    const post = (x:number,y:number,z:number,h:number,m:string) => box(x,y,z,x,y+h-1,z,m);
    const deck = (x:number,y:number,z:number,a:number,b:number,m:string) => box(x-a,y,z-b,x+a,y,z+b,m);
    function rim(x:number,y:number,z:number,a:number,b:number,m:string,h=1) {
      for(const s of sides) {
        box(x-a,y,z+s*b,x+a,y+h-1,z+s*b,m);
        box(x+s*a,y,z-b,x+s*a,y+h-1,z+b,m);
      }
    }
    function lantern(x:number,y:number,z:number) {
      post(x,y,z,3,wood); p(x,y+1,z,amber); p(x,y,z,red);
    }
    // Continuous folded roof shell. The last three blocks of each hip sweep upwards.
    function roof(x:number,y:number,z:number,a:number,b:number,rise:number,royal=false) {
      const tile = royal ? jade : slate;
      const edge = royal ? gold : dark;
      for(let i=-a;i<=a;i++) for(let j=-b;j<=b;j++) {
        const k = Math.max(Math.abs(j),Math.abs(i)-a+b);
        const depth = b-k;
        const corner = Math.min(Math.abs(i)-a,Math.abs(j)-b);
        const up = corner===0 ? 2 : corner>=-2 ? 1 : 0;
        const level = y+Math.round(rise*(depth/b)**1.55)+up;
        const rib = Math.abs(i)-a+b===Math.abs(j);
        const color = depth===0 ? edge : rib ? dark : tile;
        p(x+i,level,z+j,color);
        if(depth===0 || up || rib) p(x+i,level-1,z+j,depth===0 ? wood : tile);
        if(corner===0) p(x+i,level+1,z+j,gold);
      }
      box(x-a+b-1,y+rise+1,z,x+a-b+1,y+rise+1,z,royal ? gold : jade);
      for(const s of sides) post(x+s*(a-b+1),y+rise+2,z,2,gold);
      for(const s of sides) for(const t of sides) lantern(x+s*(a-1),y-2,z+t*(b-1));
    }
    function pavilion(x:number,y:number,z:number,a:number,b:number,h:number,open=false) {
      deck(x,y,z,a+1,b+1,wood);
      deck(x,y,z,a,b,floor);
      for (let side=0;side<4;side++) {
        const span = side%2 ? b : a;
        const face = (u:number,v:number,d:number,m:string) => {
          const r=(side%2?a:b)+d;
          const dx=[u,r,-u,-r][side]!, dz=[r,-u,-r,u][side]!;
          p(x+dx,y+v,z+dz,m);
        };
        for(let u=-span;u<=span;u++) {
          const col = (span-Math.abs(u))%4===0 && Math.abs(u)>=2;
          const door = !(side%2) && Math.abs(u)<=(a>=8?2:1);
          if(!open && !door) for(let v=1;v<h;v++) {
            const window = v>=2 && v<=h-2;
            face(u,v,0,window ? (u%2===0 ? wood : v===2 ? amber : white) : ochre);
          }
          if(col) {
            for(let v=1;v<=h;v++) face(u,v,0,v===1?dark:red);
            face(u,h-1,1,gold); face(u,h,1,red); face(u,h,2,wood);
          }
          face(u,h,0,wood); face(u,h+1,0,red);
        }
      }
    }
    function base(x:number,z:number,a:number,b:number,h:number) {
      for(let y=1;y<=h;y++) {
        const inset = Math.floor(y/3);
        rim(x,y,z,a-inset,b-inset,y===h ? trim : y%3===0 ? dark : rock);
        if(y%3===0) rim(x,y,z,a-inset+1,b-inset+1,rock);
      }
      deck(x,h,z,a-Math.floor(h/3),b-Math.floor(h/3),trim);
    }
    function spire(x:number,y:number,z:number) {
      post(x,y,z,8,gold);
      for(const j of [0,2,4]) deck(x,y+j,z,1,1,j===0?jade:gold);
      p(x,y+6,z,lamp);
    }
    function tree(x:number,z:number,h:number,s:number,pink:boolean) {
      const trunk='brown_terracotta';
      post(x,1,z,h,trunk);
      box(x-2,h-2,z,x+2,h-2,z,trunk);
      post(x+2*s,h-1,z,2,trunk);
      box(x,h-1,z-2,x,h-1,z+2,trunk);
      const crown = (u:number,y:number,t:number,r:number,m:string) => {
        deck(u,y,t,r,r-1,m); deck(u,y,t,r-1,r,m); deck(u,y+1,t,r-1,r-1,m);
      };
      if(pink) {
        crown(x-2*s,h-1,z,2,'pink_concrete');
        crown(x+2*s,h,z+1,2,'pink_wool');
        crown(x,h,z-2,2,'pink_wool');
        crown(x,h+1,z,2,'pink_wool');
        deck(x+s,h+2,z,1,1,'white_wool');
      } else {
        for(let i=0;i<3;i++) crown(x,h-3+i*2,z,3-i,'green_wool');
        p(x,h+3,z,'green_wool');
      }
    }
    // Roads, grass courts and two reflecting basins with a raised bridge.
    deck(0,0,41,42,36,'moss_block');
    box(-6,0,6,6,0,94,trim);
    box(-3,0,41,3,0,94,rock);
    for (const s of sides) {
      box(4*s,0,40,4*s,0,94,white);
      for(const z of [35,44,61,70]) box(-39,0,z-1,39,0,z+1,rock);
      for(const x of [20,34]) box(s*x-1,0,9,s*x+1,0,73,trim);
    }
    deck(0,0,53,37,7,dark);
    deck(0,0,53,36,6,'cyan_concrete');
    deck(0,0,53,35,5,'light_blue_stained_glass');
    for(let z=45;z<=61;z++) {
      const y=Math.min(3,8-Math.abs(z-53));
      box(-4,y,z,4,y,z,floor);
      if(Math.abs(z-53)>=5 && y>0) for(let x=-3;x<=3;x++) stair(x,y,z,'spruce_stairs',z>53?3:2);
      for(const s of sides) {
        p(4*s,y+1,z,red);
        if((z-45)%4===0) { post(4*s,y,z,3,red); p(4*s,y+3,z,gold); }
      }
    }
    // Perimeter walls with a walkable parapet and corner watch houses.
    for(const s of sides) {
      box(s*42-1,0,5,s*42+1,5,76,rock);
      box(s*42-1,6,5,s*42+1,6,76,dark);
      box(-42,0,4,42,5,6,rock); box(-42,6,4,42,6,6,dark);
      for(let z=6;z<77;z+=3) box(s*43,7,z,s*43,7,z+1,trim);
      for(let z=13;z<75;z+=9) {
        box(s*44,0,z,s*44,5,z+1,dark);
        box(s*44,6,z,s*44,6,z+1,trim);
        p(s*44,4,z,amber);
      }
      for(let x=-42;x<=42;x+=3) box(x,7,4,x+1,7,4,trim);
      const l=s<0?-42:5,r=s<0?-5:42;
      box(l,0,75,r,5,77,rock); box(l,6,75,r,6,77,dark);
      for(let x=l;x<r;x+=3) box(x,7,77,x+1,7,77,trim);
      for(const z of [7,76]) {
        const x=s*40;
        base(x,z,5,5,7); pavilion(x,7,z,3,3,4); roof(x,13,z,6,6,3);
        post(x,17,z,4,gold);
      }
      // Covered galleries between the corner houses and side courts.
      for(const z of [19,38,64]) {
        const x=s*37;
        deck(x,1,z,2,7,floor);
        for(const dx of [-2,2]) for(let j=-6;j<=6;j+=4) post(x+dx,2,z+j,4,red);
        for(let i=-3;i<=3;i++) box(x+i,6+Math.floor((3-Math.abs(i))/2),z-7,x+i,6+Math.floor((3-Math.abs(i))/2),z+7,jade);
      }
    }
    // Grand hall on a hollow, stepped stone plinth.
    base(0,22,22,14,9);
    pavilion(0,9,22,16,8,8);
    roof(0,19,22,21,13,5,true);
    pavilion(0,23,22,12,6,6);
    roof(0,31,22,17,10,5,true);
    pavilion(0,35,22,8,4,5);
    roof(0,42,22,13,8,5,true);
    spire(0,48,22);
    box(-2,9,19,2,9,32,red);
    for (const s of sides) {
      for(const x of [6,12]) for(const z of [17,22,27]) {
        post(x*s,10,z,8,red);
        p(x*s,10,z,dark); p(x*s,16,z,gold);
        lantern(x*s-s,14,z);
        box(x*s-1,17,z,x*s+1,17,z,wood);
      }
      for(const x of [8,13,18]) {
        box(x*s-1,1,36,x*s+1,5,36,dark);
        post(x*s,2,37,3,ochre); p(x*s,4,37,amber);
      }
    }
    for(const s of sides) {
      for(let x=6;x<=18;x+=3) post(s*x,10,33,2,white);
      box(s<0?-18:6,11,33,s<0?-6:18,11,33,white);
      for(const x of [5,10,15]) {
        post(s*x,10,31,7,red); p(s*x,16,31,gold);
      }
      post(3*s,10,18,4,gold); p(3*s,14,18,amber);
    }
    deck(0,10,17,2,2,ochre); deck(0,11,17,1,1,gold);
    box(-1,12,16,1,14,16,gold); p(0,13,16,red);
    for(let i=0;i<=9;i++) {
      const z=43-i;
      box(-5,0,z,5,i,z,rock); box(-4,i,z,4,i,z,white);
      box(-1,i,z,1,i,z,red);
      if(i>0) for(let x=-4;x<=4;x++) stair(x,i,z,Math.abs(x)<2?'red_nether_brick_stairs':'quartz_stairs');
      for(const s of sides) {p(s*5,i+1,z,trim);if(i%3===0) p(s*5,i+2,z,lamp);}
    }
    // Twin five-storey pagodas, with smaller court shrines and flowers.
    for(const s of sides) {
      const x=s*29;
      base(x,30,7,7,3);
      for(let i=0;i<5;i++) {
        const y=3+i*8, r=5-Math.floor(i/2);
        pavilion(x,y,30,r,r,5); roof(x,y+7,30,r+3,r+3,3);
      }
      spire(x,46,30);
      for(let j=0;j<=3;j++) box(x-2,0,40-j,x+2,j,40-j,trim);
      pavilion(s*25,1,66,6,3,5,true); roof(s*25,8,66,9,6,4,true);
      for(const [u,z,h] of [[13,65,6],[31,43,6],[15,43,5],[24,12,7],[35,86,6],[19,87,5]] as const)
        tree(s*u,z,h,s,true);
      for(const [u,z] of [[23,41],[30,16],[37,55],[10,83],[8,47],[24,80]] as const)
        tree(s*u,z,7,-s,false);
      for(const z of [14,27,40,64,72,83,91]) {
        const u=s*(z<35? 24:7);
        post(u,1,z,4,dark); deck(u,4,z,1,1,wood);
        post(u,5,z,2,amber); deck(u,7,z,1,1,jade); p(u,8,z,gold);
      }
      for(const z of [47,59]) for(const u of [13,23,33]) {p(u*s,1,z,'green_wool');p(u*s,2,z,'pink_wool');}
      for(const u of [19,35]) {
        const z=u===19?87:86;
        deck(u*s,0,z,6,5,trim);deck(u*s,0,z,5,4,'moss_block');
        for(const t of sides) box(u*s-4,1,z+t*4,u*s+4,1,z+t*4,'green_wool');
      }
      for(const u of [12,21,30]) {
        const z=51+u%5;
        deck(u*s,0,z,1,1,'green_wool'); p(u*s,1,z,'pink_wool');
        p(u*s+2,0,z+1,lamp);
      }
      for(const z of [75,76,77]) {
        box(s<0?-5:4,6,z,s<0?-4:5,7,z,rock);
        box(-5,8,z,5,8,z,rock);
      }
      for(const u of [6,10]) post(s*u,1,79,9,red);
      for(const u of [14,30]) {
        post(s*u,6,76,13,wood); p(s*u,19,76,gold);
        box(s*u,13,77,s*u,17,80,red);box(s*u,14,78,s*u,16,78,gold);
      }
    }
    pavilion(0,9,76,10,3,5,true); roof(0,16,76,14,6,3);
    pavilion(0,19,76,6,2,4); roof(0,25,76,10,5,3,true);
    box(-5,8,79,5,9,79,wood);box(-3,8,80,3,9,80,red);
    for(const u of [-2,0,2]) p(u,9,81,gold);
    for(const s of sides) lantern(4*s,6,79);
    // Keep a continuous three-block-high walk from the southern road to the throne.
    for(let z=94;z>=20;z--) {
      const y=z>=45 && z<=61 ? Math.min(3,8-Math.abs(z-53)) : Math.max(0,Math.min(9,43-z));
      for(let x=46;x<=48;x++) {
        if (!w.get(x,y,z)) throw Error(`Missing path at ${x},${y},${z}`);
        for(let n=1;n<=3;n++) if(w.get(x,y+n,z)) throw Error(`Obstruction at ${x},${y+n},${z}`);
      }
    }
    return w;
  },
});
