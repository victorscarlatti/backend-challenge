import { Module } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import ormConfig from './infrastructure/persistence/mikro-orm.config';

@Module({
  imports: [MikroOrmModule.forRoot(ormConfig)],
})
export class AppModule {}
