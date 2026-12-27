# Draws the finished top of a print from its G-code: every spot shows the filament that was laid down last. Args: file, out.png, x0 x1 y0 y1 (mm from the middle of the part)
import sys,re,numpy as np

f,out,x0,x1,y0,y1=sys.argv[1],sys.argv[2],*map(float,sys.argv[3:7]); R=50
cx,cy=(map(float,sys.argv[7:9]) if len(sys.argv)>8 else (128,128))
pal={0:(245,245,245),1:(27,27,27),2:(147,94,60)}
W,H=int((x1-x0)*R),int((y1-y0)*R); img=np.full((H,W,3),(200,210,220),np.uint8)
x=y=z=0;t=0;feat='';w=.22;rel=True;e0=0
yy,xx=np.mgrid[0:H,0:W]
for l in open(f,errors='ignore'):
    if l[0]=='T' and l[1:].split(';')[0].strip().isdigit():
        n=int(l[1:].split(';')[0]); t=n if n<4 else t
    elif l.startswith((';TYPE:','; FEATURE:')): feat=l.split(':',1)[1].strip()
    elif l.startswith((';WIDTH:','; LINE_WIDTH:')): w=float(l.split(':')[1])
    elif l.startswith('M82'): rel=False
    elif l.startswith('M83'): rel=True
    elif l.startswith('G92 E0'): e0=0
    elif l[:3] in('G0 ','G1 ','G2 ','G3 '):
        d={k:float(v) for k,v in re.findall(r' ([XYZEIJ])(-?[\d.]+)',l.split(';')[0]) if v not in('.','-')}
        a,b=d.get('X',x),d.get('Y',y); z=d.get('Z',z)
        ex=d.get('E',0) if rel else (d['E']-e0 if 'E' in d else 0)
        if not rel and 'E' in d: e0=d['E']
        if ex>0 and (a!=x or b!=y) and not re.search('upport|ower|Skirt|Brim|Custom|Flush',feat):
            pts=[(x,y),(a,b)]
            if l[1] in'23' and 'I' in d:
                ox,oy=x+d['I'],y+d.get('J',0); r=np.hypot(x-ox,y-oy); A=np.arctan2(y-oy,x-ox); B=np.arctan2(b-oy,a-ox)
                if l[1]=='2' and B>=A: B-=2*np.pi
                if l[1]=='3' and B<=A: B+=2*np.pi
                k=max(2,int(abs(B-A)*r/.05)); pts=[(ox+r*np.cos(q),oy+r*np.sin(q)) for q in np.linspace(A,B,k)]
            for (px,py),(qx,qy) in zip(pts,pts[1:]):
                X0,Y0,X1,Y1=[(px-cx-x0)*R,(y1-(py-cy))*R,(qx-cx-x0)*R,(y1-(qy-cy))*R]; h=w/2*R
                i0,i1=int(max(0,min(X0,X1)-h)),int(min(W,max(X0,X1)+h+1)); j0,j1=int(max(0,min(Y0,Y1)-h)),int(min(H,max(Y0,Y1)+h+1))
                if i0>=i1 or j0>=j1: continue
                gx,gy=xx[j0:j1,i0:i1]+.5,yy[j0:j1,i0:i1]+.5; dx,dy=X1-X0,Y1-Y0; L=dx*dx+dy*dy or 1
                s=np.clip(((gx-X0)*dx+(gy-Y0)*dy)/L,0,1); m=np.hypot(gx-X0-s*dx,gy-Y0-s*dy)
                hit=m<=h; sh=(1-.35*(m[hit]/h)**2)[:,None]; img[j0:j1,i0:i1][hit]=(np.array(pal.get(t,(255,0,255)))*sh+12*(1-sh)).clip(0,255)
        x,y=a,b
open(out,'wb').write(b'P6 %d %d 255\n'%(W,H)+img.tobytes())
