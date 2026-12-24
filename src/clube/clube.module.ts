import { Module, forwardRef } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { ClubeService } from './clube.service';
import { ClubeController } from './clube.controller';
import { ClubeGuard } from './clube.guard';

@Module({
  imports: [
    PrismaModule,
    forwardRef(() => WhatsappModule),
    JwtModule.register({
      secret: process.env.JWT_SECRET || 'super-secret-key',
      signOptions: { expiresIn: '30d' },
    }),
  ],
  controllers: [ClubeController],
  providers: [ClubeService, ClubeGuard],
  exports: [ClubeService],
})
export class ClubeModule {}
