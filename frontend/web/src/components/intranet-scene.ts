// Orthographic projection. World Y is height, with the cabling on the XZ plane.
type Point = [number, number];
type Paint = string | CanvasGradient;
type Context = CanvasRenderingContext2D;

const stops = [
    [350, 410, 530, 0, 45, 0, 640],
    [400, 455, 495, 0, 50, 0, 660],
    [440, 470, 450, 0, 35, 0, 700],
    [375, 405, 525, 12, 40, 8, 665],
];
const nodes: Point[] = [[-241, 4], [94, -222], [-37, 255], [244, 61]];
const ice = ['#ffffff', '#d6e7f3', '#a5c1d7', '#fbffff'];
const metal = ['#ecf7ff', '#a5bbd0', '#67839f', '#365470'];
const graphite = ['#38516b', '#1a314c', '#0b2036', '#49617a'];
const cyan = ['#2ff4dc', '#b2ffff', '#04b8ba'];

function rounded(c: Context, x: number, y: number, w: number, h: number, r: number, fill: Paint, border?: string) {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fillStyle = fill;
    c.fill();
    if (border) { c.strokeStyle = border; c.lineWidth = .9; c.stroke(); }
}

function gradient(c: Context, colors: string[], x: number, y: number, w: number, h: number) {
    const g = c.createLinearGradient(x, y, x + w, y + h);
    colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
    return g;
}

function light(c: Context, x: number, y: number, r: number, color: string) {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, color.slice(0, 7) + '00');
    c.fillStyle = g;
    c.fillRect(x - r, y - r, r * 2, r * 2);
}

export function drawNetwork(c: Context, stage: number, yaw: number, tilt: number, dark: boolean, selection: string) {
    const index = Math.min(Math.floor(stage), 2);
    const [cx, cy, cz, tx, ty, tz, width] = stops[index].map((n, i) => n + (stops[index + 1][i] - n) * (stage - index));
    const az = Math.atan2(cx - tx, cz - tz) + yaw;
    const el = Math.atan2(cy - ty, Math.hypot(cx - tx, cz - tz)) + tilt;
    const a = Math.cos(az), b = Math.sin(az), d = Math.sin(el), e = Math.cos(el);
    const project = (x: number, y: number, z: number): Point => [
        a * (x - tx) - b * (z - tz),
        (b * (x - tx) + a * (z - tz)) * d - (y - ty) * e,
    ];
    const scale = c.canvas.width / width;
    c.setTransform(scale, 0, 0, scale, c.canvas.width / 2, c.canvas.height * .52);
    const active = selection === 'browser' ? 3 : selection.startsWith('macos') ? 2 :
        selection === 'windows' || selection === 'linux-x64' ? 1 : -1;
    const plane = (x: number, y: number, z: number, face: 'front' | 'top' | 'side', draw: () => void) => {
        c.save();
        const [u, v] = project(x, y, z);
        if (face === 'top') c.transform(a, b*d, -b, a*d, u, v);
        else if (face === 'front') c.transform(a, b*d, 0, e, u, v);
        else c.transform(b, -a*d, 0, e, u, v);
        draw();
        c.restore();
    };

    // A rounded extruded profile, with two visible sides and a separate machined lip.
    function slab(x: number, y: number, z: number, w: number, depth: number, height: number, r: number, sides: string[], top: string[], edge = '#ffffffa6') {
        const hw = w / 2, hd = depth / 2;
        const outline: Point[] = [];
        for (const [ox, oz, angle] of [[-hw+r,hd-r,Math.PI-az],[hw-r,hd-r,Math.PI/2],[hw-r,-hd+r,0]]) {
            const end = ox < 0 ? Math.PI/2 : oz > 0 ? 0 : -az;
            for (let i = 0; i <= 8; i++) {
                const theta = angle + (end-angle)*i/8;
                outline.push(project(x+ox+Math.cos(theta)*r, y, z+oz+Math.sin(theta)*r));
            }
        }
        const l = outline[0][0], w2 = outline[outline.length - 1][0]-l;
        c.beginPath();
        for (const [u,v] of outline) c.lineTo(u,v);
        for (let i=outline.length-1;i>=0;i--) c.lineTo(outline[i][0],outline[i][1]+height*e);
        c.closePath();
        c.fillStyle = gradient(c, sides, l, 0, w2, 0); c.fill();
        plane(x,y,z,'top',()=>rounded(c,-hw,-hd,w,depth,r,gradient(c,top,-hw,-hd,w,depth),edge));
    }

    function base(x: number, z: number, w: number, depth: number, h: number, selected: boolean) {
        plane(x,0,z,'top',()=>{
            c.save(); c.scale(1,depth/w);
            light(c,0,9,w*.85, dark ? '#000917d9' : '#22476a55');
            if (selected) light(c,0,0,w*1.02,'#02d8cc66');
            c.restore();
            rounded(c,-w/2-7,-depth/2-7,w+14,depth+14,17,'#53cfdd0c',selected?'#06c6bd':dark?'#6bdfe24d':'#689ab555');
        });
        slab(x,h-4,z,w,depth,h-4,12,selected?cyan:metal,ice);
        slab(x,h,z,w,depth,4,12,ice, dark ? ['#9abcdc','#4d718a','#254257'] : ['#ffffff','#deeff7','#c1d8e9']);
    }

    // A fine ground lattice establishes the network plane without faking telemetry.
    plane(0,0,0,'top',()=>{
        for (let i=-360;i<=360;i+=24) {
            for(let j=-360;j<=360;j+=24) {
                const opacity=Math.max(0,1-Math.hypot(i,j)/390);
                if (!opacity) continue;
                c.globalAlpha=opacity*.55;
                c.fillStyle=dark?'#8cdcea':'#4487a0';
                c.fillRect(i,j,1.65,1.65);
            }
        }
        c.globalAlpha=1;
        for (const r of [145, 154, 285]) {
            c.beginPath(); c.arc(0,0,r,0,Math.PI*2);
            c.strokeStyle=dark?'#75eff52c':'#3d93b52e'; c.lineWidth=1;
            c.setLineDash(r===154?[3,6]:[]); c.stroke();
        }
    });
    const paths = nodes.map(([x,z], i)=>{
        const route = [project(0,1,0),project(x*.55,1,z*.55),project(x,1,z)];
        const on = active===i;
        c.lineJoin='round';c.lineCap='round';
        for(const [thickness, color] of [[on?10:7,dark?'#128c9d44':'#75c5d044'],[on?3:1.7,dark?'#4dddc9':'#139eab'],[.7,'#b3fffa']] as const){
            c.beginPath();route.forEach(([u,v])=>c.lineTo(u,v));c.lineWidth=thickness;c.strokeStyle=color;c.stroke();
        }
        return route;
    });
    function office(x:number,z:number) {
        base(x,z,112,94,10,false);
        for (const [offset, dz, w, height] of [[-18,-7,52,98],[23,12,39,64]]) {
            const xx=x+offset, zz=z+dz;
            slab(xx,10+height,zz,w,43,height,3,metal,ice);
            plane(xx,height+10,zz+21.6,'front',()=>{
                for (let y=7;y<height-6;y+=10) {
                    rounded(c,-w/2+3,y,w-6,6,1,'#2c516e');
                    for(let k=6;k<w-6;k+=8)rounded(c,-w/2+k,y,4.8,5,0,(k+y)%3===0?'#7be6e3':'#82aac5');
                }
            });
            plane(xx+w/2,height+10,zz,'side',()=>{
                for(let y=7;y<height-6;y+=10)rounded(c,-18,y,36,6,1,'#284868');
            });
            slab(xx,height+13,zz,w+2,45,3,2,metal,ice);
            slab(xx,height+18,zz,18,20,5,2,metal,ice);
        }
    }

    function screen(x:number,y:number,z:number,w:number,h:number,phone=false) {
        slab(x,y,z,w,6,h,2,metal,ice);
        plane(x,y,z+3.1,'front',()=>{
            rounded(c,-w/2,0,w,h,phone?6:3,'#10243a','#8eaac1');
            rounded(c,-w/2+3,3,w-6,h-6,3,gradient(c,['#155166','#137e89','#112e46'],-w/2,0,w,h));
            if(stage>2.08){
                c.globalAlpha=Math.min(1,(stage-2.08)*1.8);
                for(let i=0;i<(phone?2:4);i++) {
                    const tw=phone?w-10:(w-12)/2, th=(h-12)/2;
                    const left=-w/2+5+(phone?0:i%2)*(tw+2), top=5+(phone?i:Math.floor(i/2))*(th+2);
                    rounded(c,left,top,tw,th,2,['#578ba4','#4aa5a7','#6886a3','#358393'][i]);
                    const mid=left+tw/2;
                    c.fillStyle='#d0eff4'; c.beginPath();c.arc(mid,top+th*.38,th*.18,0,7);c.fill();
                    rounded(c,mid-th*.32,top+th*.62,th*.64,th*.33,5,'#c7ebef');
                }
            }else{
                const size=Math.min(w,h)*.35;
                rounded(c,-size*.65,h/2-size*.36,size,.72*size,3,'#b5fff9');
                c.beginPath();c.moveTo(size*.43,h/2-size*.15);c.lineTo(size*.76,h/2-size*.34);c.lineTo(size*.76,h/2+size*.34);c.lineTo(size*.43,h/2+size*.15);c.fill();
            }
        });
    }
    office(...nodes[0]);
    const [mx,mz]=nodes[1];
    base(mx,mz,134,82,10,active===1);
    slab(mx,14,mz,43,25,4,3,metal,ice);
    slab(mx,38,mz,16,7,24,1,metal,ice);
    screen(mx,99,mz,116,71);
    slab(mx,102,mz,18,7,5,2,graphite,metal);

    base(0,0,222,190,15,selection==='server');
    slab(0,18,0,196,164,4,12,cyan,graphite);
    const lift = Math.max(0,1-Math.abs(stage-1));
    for (let i=0;i<4;i++) {
        const y=50+i*35+lift*i*3;
        slab(0,y-2,0,183,148,30,10,graphite,metal);
        slab(0,y,0,185,150,5,10,metal,ice);
        plane(0,y-5,75,'front',()=>{
            rounded(c,-84,1,168,24,4,gradient(c,['#1f3b55','#0b1929','#152e46'],-84,0,168,0),'#8ba5b7');
            for(let j=0;j<3;j++){
                const left=-76+j*38;
                rounded(c,left,5,34,15,2,'#061422','#405974');
                for(let n=0;n<8;n++)rounded(c,left+3+n*3.8,7,1.25,11,.55,'#29425b');
                rounded(c,left+2,18,8,1.2,.5,'#5dfff3');
            }
            for(let j=0;j<4;j++)rounded(c,42+j*7,8,3,7,1,j===3?'#638696':'#51f7d5');
            rounded(c,72,10,5,5,2.5,'#b4fff4');
        });
        plane(91.55,y-5,0,'side',()=>{
            for(let j=-58;j<58;j+=4)rounded(c,j,4,2,16,1,'#091b2a');
        });
        slab(0,y+2,0,178,142,2,9,cyan,graphite);
    }
    const lid=166+24*lift;
    slab(0,lid,0,185,150,10,12,['#ebffff','#a6d9e6','#f7ffff','#60a2be','#5f889e'],['#ffffff','#daedf5','#a2c4d8','#f6ffff']);
    plane(0,lid+.5,0,'top',()=>{
        rounded(c,-85,-68,170,136,8,'#d6faff38','#ffffffc0');
        for (const x of [-77,77]) for(const y of [-60,60])rounded(c,x-2,y-2,4,4,2,'#688ba0','#fafefe');
        c.lineWidth=8;c.strokeStyle='#176074';c.beginPath();c.arc(0,0,27,0,7);c.stroke();
        c.beginPath();c.moveTo(10,10);c.lineTo(32,32);c.stroke();
    });

    const [lx,lz]=nodes[2];
    base(lx,lz,136,104,10,active===2);
    slab(lx,14,lz,114,66,4,5,metal,ice);
    plane(lx,14.2,lz,'top',()=>{
        rounded(c,-49,-27,98,33,3,'#203951');
        for(let i=0;i<5;i++)for(let j=0;j<13;j++)rounded(c,-47+j*7.3,-25+i*6,6,4.6,.8,'#7189a1');
        rounded(c,-15,10,30,17,2,'#96afc3','#d4e4ef');
    });
    screen(lx,81,lz-30,113,67);
    const [px,pz]=nodes[3];
    base(px,pz,78,76,10,active===3);
    slab(px,16,pz,52,28,6,4,metal,ice);
    screen(px,105,pz,46,91,true);
    plane(px,105,pz+3.2,'front',()=>rounded(c,-7,4,14,3,2,'#061421'));

    // Keep the individual light packets separate from the cached hardware.
    return (ctx: Context, time: number) => {
        ctx.setTransform(scale,0,0,scale,ctx.canvas.width/2,ctx.canvas.height*.52);
        paths.forEach((path,i)=>{
            const t=(time/2450+i*.27)%1;
            const start=path[0],end=path[2];
            const p=0.51+t*.29;
            const u=start[0]+(end[0]-start[0])*p, v=start[1]+(end[1]-start[1])*p;
            if(v<0&&Math.abs(u)<116)return;
            light(ctx,u,v,active===i?18:11,dark?'#42fff5cd':'#13bcbc91');
            rounded(ctx,u-2.5,v-2.5,5,5,2.5,'#efffff','#09b5af');
        });
    };
}
